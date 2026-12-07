// Calls reach the gateway unchanged, _meta and input requests included, so both protocol eras work
import {
    ProtocolError as RemoteProtocolError,
    type Progress,
    type Tool,
} from "@modelcontextprotocol/client";
import {
    CLIENT_CAPABILITIES_META_KEY,
    ProtocolError,
    Server,
    inputResponse,
    isInputRequiredResult,
    type CallToolRequest,
    type CallToolResult,
    type ClientCapabilities,
    type InputRequiredResult,
    type ServerContext,
} from "@modelcontextprotocol/server";
import { setTimeout as sleepFor } from "node:timers/promises";
import type { PinnedKey } from "@bugnet/seal";
import pkg from "../package.json" with { type: "json" };
import { orderMinutes, withNotes, type Autopay } from "./autopay.ts";
import {
    canElicitUrl,
    lostLinkText,
    linkStateOrderId,
    payLine,
    payLinkRequest,
    paymentStepResult,
    promptClosedText,
    promptId,
    promptMessage,
    promptOpenMs,
    promptTimeoutMs,
    promptTimeoutText,
    redeemArgs,
    redeemLaterResult,
    showLinkResult,
    firstWaitMs,
    readLinkState,
    waitPaid,
    type LinkOutcome,
} from "./linkpay.ts";
import type { Log } from "./log.ts";
import { notPaidLine, type NotPaid } from "./notpaid.ts";
import {
    notSpent,
    orderKey,
    readUnsure,
    recordPay,
    spentOutcome,
    spentRefusals,
    unpaidText,
    afterPaymentText,
    withAfterPayment,
    withLine,
    PaidOrders,
    lateSettling,
    type OrderRead,
    type PublicOrderState,
} from "./orders.ts";
import {
    allowanceLifeMs,
    isAllowanceOrder,
    isPaidTool,
    linkRoomMs,
    minPayWaitMs,
    payTimeoutMs,
    maxPaymentMicros,
    paymentStep,
    payLinkRefusal,
    payRefusal,
    priceMicros,
    type OrderPayer,
    type PayOutcome,
    type PaidTool,
    type PaymentStep,
    type PayPins,
} from "./pay.ts";
import { paymentRequired } from "./payment.ts";
import type { RemoteResult, RemoteTools } from "./remote.ts";
import type { RouteOptions } from "./secrets/route.ts";
import type { SourceDeps } from "./secrets/sources.ts";
import {
    putGrantToolName,
    secretFromEnv,
    secretFromEnvName,
    secretFromEnvTool,
} from "./secrets/tool.ts";
import { handlePattern } from "./tasks.ts";

// The bundle inlines it at build time, so --version and clientInfo follow every release bump
export const version: string = pkg.version;

export interface BridgePay {
    origin: string;
    payer: OrderPayer | null;
    // From the fixed settings file; a payment step to any other wallet is never paid
    pins?: PayPins;
    orders: PaidOrders;
    status: (orderId: string, signal: AbortSignal) => Promise<PublicOrderState | null>;
    // The same page with its deadline, so a settling past it is not taken for a payment
    read?: (orderId: string, signal: AbortSignal) => Promise<OrderRead | null>;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface BridgeDeps {
    remote: RemoteTools;
    route: RouteOptions;
    pinned: readonly PinnedKey[];
    sources: SourceDeps;
    log: Log;
    now: () => number;
    // One set for the process, which bugnet_secret_from_env trusts when no one can be asked
    started: Set<string>;
    // Pays a payment step with pay or by link, absent in tests that need neither
    pay?: BridgePay;
    // How long to wait before listing the gateway's tools again after a failed listing
    relistMs?: number;
    // Pay links open in the client's URL dialog, which goes on only once the user answers it
    payLinkDialog?: boolean;
    // Opens a pay link in the default browser, absent when pay_open_browser is off
    openPayPage?: (url: string) => void;
    // Present only with autopay on, which pays with the key signer and no approval prompt
    autopay?: Autopay;
}

function toolError(text: string): CallToolResult {
    return { content: [{ type: "text", text }], isError: true };
}

// Only a start's result names a sandbox the user paid for, a status call echoes any handle given
function noteStarted(
    req: CallToolRequest,
    result: RemoteResult,
    started: Set<string>,
    owns: (orderId: string) => boolean,
    fresh: boolean,
): string | null {
    const tool = req.params.name;
    if ((tool !== "bugnet_start" && tool !== "bugnet_redeem") || isInputRequiredResult(result)) {
        return null;
    }
    const r = result as CallToolResult;
    // The handle follows the order redeemed, which a held or named order may make anyone's
    const answered = (r.structuredContent as { orderId?: unknown } | undefined)?.orderId;
    const named = (req.params.arguments as { orderId?: unknown } | undefined)?.orderId;
    const redeemed =
        typeof answered === "string" ? answered : typeof named === "string" ? named : null;
    // A fresh start forwards only an order of this bridge's own, so with no order named it is ours
    const own = redeemed === null ? fresh : owns(redeemed);
    const handle = (r.structuredContent as { handle?: unknown } | undefined)?.handle;
    if (own && !r.isError && typeof handle === "string" && handlePattern.test(handle)) {
        started.add(handle);
        return handle;
    }
    return null;
}

const approvalKey = "anthropic/requiresUserInteraction";

// Autopay pays with no approval click, so the paid tools no longer ask the client for one
function withoutApproval(tool: Tool): Tool {
    if (!isPaidTool(tool.name) || tool._meta?.[approvalKey] === undefined) return tool;
    const meta = { ...tool._meta };
    delete meta[approvalKey];
    const rest: Tool = { ...tool };
    delete rest._meta;
    return Object.keys(meta).length > 0 ? { ...rest, _meta: meta } : rest;
}

function errText(e: unknown): string {
    return e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : "unknown error";
}

function isLinkState(state: unknown): state is string {
    return typeof state === "string" && state.startsWith("p1.");
}

function quoteIdOf(args: Record<string, unknown>): string | undefined {
    return typeof args.quoteId === "string" ? args.quoteId : undefined;
}

// The SDK lifts a request's envelope and input responses out of params, so they are put back
function forwardParams(
    req: CallToolRequest,
    ctx: ServerContext,
    caps: ClientCapabilities | undefined,
): Record<string, unknown> {
    const params: Record<string, unknown> = { ...req.params };
    for (const lifted of ["_meta", "inputResponses", "requestState"]) delete params[lifted];
    const state = ctx.mcpReq.requestState();
    const meta: Record<string, unknown> = { ...ctx.mcpReq._meta };
    // The bridge's client asks for progress itself and relays it under the caller's token
    delete meta.progressToken;
    if (caps) meta[CLIENT_CAPABILITIES_META_KEY] = caps;
    params._meta = meta;
    // A link state and its answer are the bridge's own, the gateway never sees them
    if (isLinkState(state)) return params;
    if (ctx.mcpReq.inputResponses) params.inputResponses = ctx.mcpReq.inputResponses;
    if (typeof state === "string") params.requestState = state;
    return params;
}

// The gateway's reserved io.modelcontextprotocol keys describe its connection, not the bridge's
function withoutEnvelope(result: RemoteResult): RemoteResult {
    const meta = result._meta as Record<string, unknown> | undefined;
    if (!meta) return result;
    const kept = Object.entries(meta).filter(([k]) => !k.startsWith("io.modelcontextprotocol/"));
    const rest: Record<string, unknown> = { ...result };
    delete rest._meta;
    if (kept.length > 0) rest._meta = Object.fromEntries(kept);
    return rest as RemoteResult;
}

// A link that fails these may not be the order's own page, so it is never shown or opened
const linkChecks: ReadonlySet<string> = new Set(["origin", "path", "memo"]);

const waitingInPay = "waiting for the payment to be approved in pay";

// The client never sees an answer that lands after it gave up, so its order stays held
function unseen(result: RemoteResult, signal: AbortSignal): boolean {
    return signal.aborted || isInputRequiredResult(result);
}

// An order a call names is used up once the call succeeds or the gateway abandoned it
function dropUsed(
    req: CallToolRequest,
    result: RemoteResult,
    orders: PaidOrders,
    signal: AbortSignal,
): void {
    const name = req.params.name;
    const orderId = (req.params.arguments as { orderId?: unknown } | undefined)?.orderId;
    if (!isPaidTool(name) && name !== "bugnet_redeem") return;
    if (typeof orderId !== "string" || unseen(result, signal)) return;
    const r = result as CallToolResult;
    const refusal = (r.structuredContent as { refusal?: unknown } | undefined)?.refusal;
    if (!r.isError || refusal === "abandoned") orders.drop(orderId);
}

// One counter per call, so progress rises across the bridge's own notes and the gateway's
function progressFor(ctx: ServerContext): {
    note: (message: string) => void;
    relay: ((p: Progress) => void) | undefined;
} {
    const token = ctx.mcpReq._meta?.progressToken;
    let count = 0;
    const note = (message: string) => {
        if (token === undefined) return;
        count += 1;
        // eslint-disable-next-line test-honesty/no-empty-catch -- a progress note is best effort
        ctx.mcpReq
            .notify({
                method: "notifications/progress",
                params: { progress: count, message, progressToken: token },
            })
            .catch(() => {});
    };
    return { note, relay: token === undefined ? undefined : (p) => note(p.message ?? "") };
}

// Returns the result of the call that redeemed a paid order, dropping the order when it is spent
function settle(
    orders: PaidOrders,
    result: RemoteResult,
    step: PaymentStep,
    signal: AbortSignal,
    // The bridge sent the order and claim itself, so the agent may never have seen the claim
    sent?: { quoteId: string | undefined },
): RemoteResult {
    if (unseen(result, signal)) return result;
    const r = result as CallToolResult;
    if (!r.isError) {
        orders.drop(step.orderId);
        return result;
    }
    const refusal = (r.structuredContent as { refusal?: unknown } | undefined)?.refusal;
    if (typeof refusal === "string" && !notSpent.has(refusal) && spentRefusals.has(refusal)) {
        orders.drop(step.orderId);
        return withAfterPayment(r, step, true);
    }
    // Settling may be an unpaid order just past its deadline, so it is never called paid
    if (refusal === "settling") {
        if (!sent) return result;
        return withLine(
            r,
            ` Call ${step.tool} again with orderId and claim${redeemArgs(step, sent.quoteId)} ` +
                "once it confirms. Bugnet says if it expired unpaid.",
        );
    }
    return withAfterPayment(r, step);
}

// The step's deadline, else the page's on Payments' clock, else an allowance's 5-minute life
// Settles once the call is cancelled, so a wait on another call's flight ends with it
function cancelOf(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
    });
}

async function orderLife(
    pay: BridgePay,
    sc: Record<string, unknown> | undefined,
    orderId: string,
    allowance: boolean,
    now: number,
    ctx: ServerContext,
): Promise<number | undefined> {
    const given = typeof sc?.expiresAt === "string" ? Date.parse(sc.expiresAt) : NaN;
    if (Number.isFinite(given)) return given - now;
    const signal = AbortSignal.any([ctx.mcpReq.signal, AbortSignal.timeout(10_000)]);
    const read = await pay.read?.(orderId, signal).catch(() => null);
    if (read?.expiresAt !== undefined) return read.expiresAt - (read.now ?? now);
    return allowance ? allowanceLifeMs : undefined;
}

// The state, or "late" for a settling read past the order's deadline, or "?" when unreadable
async function readOrder(
    pay: BridgePay,
    orderId: string,
    signal: AbortSignal,
    now: number,
): Promise<PublicOrderState | "late" | "?" | null> {
    try {
        if (!pay.read) return await pay.status(orderId, signal);
        const read = await pay.read(orderId, signal);
        return lateSettling(read, now) ? "late" : (read?.state ?? null);
    } catch {
        return "?";
    }
}

export function buildBridgeServer(deps: BridgeDeps): Server {
    const instructions = deps.remote.instructions();
    const server = new Server(
        { name: "bugnet-bridge", title: "Bugnet sandboxes", version },
        {
            capabilities: { tools: { listChanged: true } },
            ...(instructions ? { instructions } : {}),
        },
    );
    const clientCapabilities = (ctx: ServerContext): ClientCapabilities | undefined =>
        ((ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
            CLIENT_CAPABILITIES_META_KEY
        ] as ClientCapabilities | undefined) ?? server.getClientCapabilities();
    const secretDeps = { ...deps, clientCapabilities };
    // A client that can open links gets the pay link, any other the payment step to show the user
    // Without the dialog the agent shows the link and bugnet_redeem waits for the payment itself
    const linkDialog = (ctx: ServerContext): boolean =>
        deps.payLinkDialog === true && canElicitUrl(clientCapabilities(ctx));
    // Once per order, and only a link on the pay origin at the order's own path
    const openPage = (pay: BridgePay, step: PaymentStep): void => {
        if (!deps.openPayPage || payLinkRefusal(step, pay.origin) !== null) return;
        if (pay.orders.firstOpen(step.orderId)) deps.openPayPage(new URL(step.payUrl).href);
    };
    // On a 2025 connection a client that takes URL prompts closes one when told the order is paid
    const urlPrompts = (ctx: ServerContext): boolean => {
        const version = server.getNegotiatedProtocolVersion();
        return (
            version !== undefined &&
            version >= "2025-11-25" &&
            version < "2026-07-28" &&
            canElicitUrl(clientCapabilities(ctx))
        );
    };
    // Without pay no order is held or swapped, so a fresh start's own order is kept here instead
    const ownOrders = deps.pay?.orders ?? new PaidOrders(deps.now);
    // Only a start that named no order and carried no payment gets an order of this bridge's own
    const freshStart = (req: CallToolRequest, ctx: ServerContext): boolean => {
        const args = (req.params.arguments ?? {}) as { orderId?: unknown; payment?: unknown };
        return (
            req.params.name === "bugnet_start" &&
            args.orderId === undefined &&
            args.payment === undefined &&
            ctx.mcpReq._meta?.["x402/payment"] === undefined
        );
    };
    const markOwnFrom = (result: RemoteResult): void => {
        if (isInputRequiredResult(result)) return;
        const id = ((result as CallToolResult).structuredContent as { orderId?: unknown })?.orderId;
        if (typeof id === "string") ownOrders.markOwn(id);
    };

    let relist: NodeJS.Timeout | undefined;
    // After a listing without the gateway's tools, keep trying and tell the client once it works
    const scheduleRelist = () => {
        if (relist) return;
        relist = setTimeout(async () => {
            relist = undefined;
            try {
                await deps.remote.listTools(AbortSignal.timeout(30_000));
                await server.sendToolListChanged().catch(() => {});
            } catch {
                scheduleRelist();
            }
        }, deps.relistMs ?? 15_000);
        relist.unref();
    };
    server.onclose = () => clearTimeout(relist);

    server.setRequestHandler("tools/list", async (_req, ctx) => {
        let remote: Tool[] = [];
        try {
            remote = await deps.remote.listTools(ctx.mcpReq.signal);
        } catch (e) {
            deps.log.warn("gateway tools unavailable", { err: errText(e) });
            scheduleRelist();
        }
        const passed = remote.filter(
            (t) => t.name !== putGrantToolName && t.name !== secretFromEnvName,
        );
        const listed = deps.autopay ? passed.map(withoutApproval) : passed;
        return { tools: [...listed, secretFromEnvTool] };
    });

    const call = (
        params: Record<string, unknown>,
        ctx: ServerContext,
        relay: ((p: Progress) => void) | undefined,
    ) =>
        deps.remote.callTool(params, {
            signal: ctx.mcpReq.signal,
            ...(relay ? { onprogress: relay } : {}),
        });

    // Redeems the order a call names once it is paid, at its link or found paid, settling its hold
    const redeemers = (
        req: CallToolRequest,
        ctx: ServerContext,
        params: Record<string, unknown>,
        pay: BridgePay,
        progress: ReturnType<typeof progressFor>,
    ) => {
        const { orders } = pay;
        const name = req.params.name;
        const args: Record<string, unknown> = { ...req.params.arguments };
        // Redeems an order paid by pay, at its link or found paid, and settles its hold
        const redeemOrder = async (paid: PaymentStep): Promise<RemoteResult> => {
            let again: RemoteResult;
            try {
                again = await call(
                    { ...params, arguments: { ...args, orderId: paid.orderId, claim: paid.claim } },
                    ctx,
                    progress.relay,
                );
            } catch (e) {
                if (ctx.mcpReq.signal.aborted) throw e;
                deps.log.warn("gateway call failed", { tool: name, err: errText(e) });
                return toolError(
                    "Bugnet's gateway did not answer, a retry may work." + afterPaymentText(paid),
                );
            }
            return settle(orders, again, paid, ctx.mcpReq.signal, { quoteId: quoteIdOf(args) });
        };
        // Polls the order's page, keeping its hold in step with what the page says
        const watch = (
            paid: PaymentStep,
            link: boolean,
            signal: AbortSignal,
            note: () => void,
        ): Promise<LinkOutcome> => {
            // The hold is set inside the poll before it ends, as a pay's outcome is
            const poll = waitPaid(
                paid.orderId,
                { status: pay.status, ...(pay.sleep ? { sleep: pay.sleep } : {}), now: deps.now },
                signal,
                note,
            ).then(
                (o) => {
                    // A timeout or review may still be paid, a refunded one goes on its next read
                    if (o === "paid") orders.markPaid(paid.orderId, "paid");
                    else if (o === "timeout" || o === "closed")
                        orders.markPaid(paid.orderId, "unknown");
                    else orders.forget(paid.orderId);
                    return o;
                },
                (e: unknown) => {
                    // The client gave up, so the next call reads the page and redeems if paid
                    orders.markPaid(paid.orderId, "unknown");
                    throw e;
                },
            );
            if (link) orders.markLink(paid.orderId);
            orders.markPaying(
                paid.orderId,
                poll.catch(() => {}),
            );
            return poll;
        };
        // Polls the order's page until it is paid, and redeems it then
        const waitAndRedeem = async (paid: PaymentStep, link: boolean): Promise<RemoteResult> => {
            const outcome = await watch(paid, link, ctx.mcpReq.signal, () =>
                progress.note(`waiting for the payment at ${paid.payUrl}`),
            );
            if (outcome === "paid") return redeemOrder(paid);
            return toolError(unpaidText(outcome, paid));
        };
        // Shows the link as the client's own prompt, waits for the payment and closes the prompt
        const promptAndRedeem = async (
            paid: PaymentStep,
            quoteId: string | undefined,
            why?: string,
        ): Promise<RemoteResult> => {
            const elicitationId = promptId(paid.orderId);
            const lead = why === undefined ? [] : [why];
            // Cancels the prompt request once the call is done, closing a prompt still unanswered
            const done = new AbortController();
            // Ends the watch once the user closed the prompt or the client could not show it
            const closed = new AbortController();
            let answer = "accept";
            let accepted = false;
            // Stops the wait for the browser fallback once the client answered the prompt
            const answered = new AbortController();
            // Closes the waiting dialog a client shows after the user accepted the prompt
            const complete = () =>
                ctx.mcpReq
                    .notify({
                        method: "notifications/elicitation/complete",
                        params: { elicitationId },
                    })
                    .catch(() => {});
            ctx.mcpReq
                .elicitInput(
                    {
                        mode: "url",
                        elicitationId,
                        url: paid.payUrl,
                        message: promptMessage(paid, why),
                    },
                    {
                        signal: AbortSignal.any([ctx.mcpReq.signal, done.signal]),
                        timeout: promptTimeoutMs,
                    },
                )
                .then(
                    (r) => r.action,
                    () => "failed",
                )
                .then((a) => {
                    answered.abort();
                    if (a === "accept") accepted = true;
                    if (a === "accept" || done.signal.aborted) return;
                    answer = a;
                    closed.abort();
                });
            // The browser opens only for a prompt still unanswered, since an accepted one opens it
            if (deps.openPayPage) {
                const pause =
                    pay.sleep ??
                    ((ms: number, s: AbortSignal) => sleepFor(ms, undefined, { signal: s }));
                // eslint-disable-next-line test-honesty/no-empty-catch -- a cut pause opens no page
                pause(promptOpenMs, AbortSignal.any([done.signal, answered.signal])).then(
                    () => openPage(pay, paid),
                    () => {},
                );
            }
            let outcome: LinkOutcome | undefined;
            try {
                outcome = await watch(
                    paid,
                    true,
                    AbortSignal.any([ctx.mcpReq.signal, closed.signal]),
                    () => progress.note(payLine(paid)),
                );
            } catch (e) {
                if (ctx.mcpReq.signal.aborted) {
                    if (accepted) await complete();
                    throw e;
                }
            } finally {
                done.abort();
            }
            // The order stays held on its link, which the agent now shows the user
            if (outcome === undefined && answer === "failed") {
                openPage(pay, paid);
                return paymentStepResult(paid, quoteId, lead);
            }
            // A payment may have landed or be settling by now, so the page is read once more
            const last =
                outcome === undefined || outcome === "timeout"
                    ? await readOrder(pay, paid.orderId, ctx.mcpReq.signal, deps.now())
                    : outcome;
            await complete();
            if (outcome === "paid" || last === "paid") {
                orders.markPaid(paid.orderId, "paid");
                return redeemOrder(paid);
            }
            if (last === "unpaid") {
                const closedBy = outcome === "timeout" ? promptTimeoutText : promptClosedText;
                return paymentStepResult(paid, quoteId, [...lead, closedBy]);
            }
            if (last === "settling") return redeemLaterResult(paid, quoteId, "settling");
            if (last === "late") return redeemLaterResult(paid, quoteId, "lapsed");
            if (last === "?") return redeemLaterResult(paid, quoteId, "unread");
            if (last === "expired" || last === null || last === "unknown_order") {
                orders.forget(paid.orderId);
                return toolError(
                    unpaidText(last === "expired" ? "expired" : "unknown_order", paid),
                );
            }
            return toolError(unpaidText("closed", paid));
        };
        return { redeemOrder, waitAndRedeem, promptAndRedeem };
    };

    // Orders whose first short redeem wait is spent, so later redeems wait the full time
    const firstWaited = new Set<string>();
    // A redeem of an order held on its pay link waits for the user to pay there, then redeems it
    const redeemFlow = async (
        req: CallToolRequest,
        ctx: ServerContext,
        params: Record<string, unknown>,
        pay: BridgePay,
        progress: ReturnType<typeof progressFor>,
    ): Promise<RemoteResult> => {
        const orderId = (req.params.arguments as { orderId?: unknown } | undefined)?.orderId;
        const held = typeof orderId === "string" ? pay.orders.heldLink(orderId) : undefined;
        // A pay or wait already running for the order owns it, so this call goes on as before
        if (!held || held.state === "paying") return call(params, ctx, progress.relay);
        const state = await pay.status(held.orderId, ctx.mcpReq.signal).catch(() => "?");
        if (state !== "unpaid" && state !== "settling") return call(params, ctx, progress.relay);
        if (state === "unpaid" && !firstWaited.has(held.orderId)) {
            firstWaited.add(held.orderId);
            const first = await waitPaid(
                held.orderId,
                { status: pay.status, ...(pay.sleep ? { sleep: pay.sleep } : {}), now: deps.now },
                ctx.mcpReq.signal,
                () => progress.note(`waiting for the payment at ${held.payUrl}`),
                firstWaitMs,
            );
            if (first === "timeout") return showLinkResult(held);
            if (first === "paid") {
                pay.orders.markPaid(held.orderId, "paid");
                return redeemers(req, ctx, params, pay, progress).redeemOrder(held);
            }
        }
        return redeemers(req, ctx, params, pay, progress).waitAndRedeem(held, true);
    };

    // Pays a paid tool's payment step and redeems the order it names
    const payFlow = async (
        req: CallToolRequest,
        ctx: ServerContext,
        params: Record<string, unknown>,
        pay: BridgePay,
        progress: ReturnType<typeof progressFor>,
    ): Promise<RemoteResult> => {
        const { orders } = pay;
        const name = req.params.name;
        const args: Record<string, unknown> = { ...req.params.arguments };
        const ownPayment =
            args.payment !== undefined || ctx.mcpReq._meta?.["x402/payment"] !== undefined;
        const key = orderKey(name, args);
        const { redeemOrder, waitAndRedeem, promptAndRedeem } = redeemers(
            req,
            ctx,
            params,
            pay,
            progress,
        );
        // An order this computer's wallet did not pay stays held on its link for the user to pay
        const linkPath = async (step: PaymentStep, why?: NotPaid): Promise<RemoteResult> => {
            orders.holdLink(step.orderId);
            const line = why === undefined ? undefined : notPaidLine(why);
            if (urlPrompts(ctx)) return promptAndRedeem(step, quoteIdOf(args), line);
            // A 2026 dialog leaves no call running to time, so its page opens at once as well
            openPage(pay, step);
            if (linkDialog(ctx)) return payLinkRequest(step, deps.now(), line);
            return paymentStepResult(step, quoteIdOf(args), line === undefined ? [] : [line]);
        };
        // A cap autopay reached is said plainly, with the link the user may still pay by hand
        const capPath = (step: PaymentStep, lines: readonly string[]): RemoteResult => {
            orders.holdLink(step.orderId);
            deps.autopay?.rememberCap(step.orderId, lines);
            return paymentStepResult(step, quoteIdOf(args), lines);
        };
        // The same order's link again, since the user can still pay it in their browser
        const sameLink = async (held: PaymentStep): Promise<RemoteResult> => {
            const capped = deps.autopay?.cappedLines(held.orderId);
            return capped ? capPath(held, capped) : linkPath(held);
        };
        const linkReturn = ctx.mcpReq.requestState();
        if (isLinkState(linkReturn)) {
            const link = readLinkState(linkReturn, name, deps.now());
            const known = orders.step(link?.orderId ?? linkStateOrderId(linkReturn) ?? "");
            const step = known?.tool === name ? known : undefined;
            if (!link) {
                return step
                    ? paymentStepResult(step, quoteIdOf(args))
                    : toolError(lostLinkText(name));
            }
            if (!step) return toolError(lostLinkText(name));
            const answer = inputResponse(ctx.mcpReq.inputResponses, "pay");
            if (answer.kind !== "elicit" || answer.action !== "accept") {
                return paymentStepResult(step, quoteIdOf(args));
            }
            return waitAndRedeem(step, true);
        }
        let held: PaymentStep | undefined;
        let forwarded = params;
        const fresh = freshStart(req, ctx);
        // A fresh start uses only an order this bridge opened, and a foreign one never hides it
        const usable = (id: string): boolean => name !== "bugnet_start" || orders.isOwn(id);
        let holding =
            !ownPayment && args.orderId === undefined && key !== null
                ? orders.heldFor(key, usable)
                : undefined;
        // A call that waited on a pay never opens an order, the held one is all it may use
        let waited = false;
        if (holding?.state === "paying") {
            // A pay for this package is still running, so no second order is opened or paid
            const flight = orders.flight(holding.orderId);
            const aborted = new Promise<void>((resolve) => {
                if (ctx.mcpReq.signal.aborted) resolve();
                ctx.mcpReq.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            if (flight) await Promise.race([flight, aborted]);
            const after = ctx.mcpReq.signal.aborted ? undefined : orders.heldFor(key!, usable);
            if (!after || after.orderId !== holding.orderId || after.state === "paying") {
                return toolError(unpaidText("timeout", holding));
            }
            holding = after;
            waited = true;
        }
        if (holding && holding.state !== "paying") {
            let use = holding.state === "paid";
            if (!use) {
                const state = await readOrder(pay, holding.orderId, ctx.mcpReq.signal, deps.now());
                // A late settling may be an unpaid order, so it is never forwarded as paid
                if (state === "late") return redeemLaterResult(holding, quoteIdOf(args), "lapsed");
                if (state === "?" || state === "paid" || state === "settling") use = true;
                // A payment under manual review may still land, so no new order is opened
                else if (state === "review") return toolError(unpaidText("closed", holding));
                else if (waited) {
                    // The pay ended unpaid, so its order's link is the way to pay it
                    if (state === "unpaid") return sameLink(holding);
                    orders.forget(holding.orderId);
                    if (state === "expired") return toolError(unpaidText("expired", holding));
                    if (state === null) return toolError(unpaidText("unknown_order", holding));
                    return toolError(unpaidText("closed", holding));
                } else if (orders.linkOpened(holding.orderId) && state === "unpaid")
                    return sameLink(holding);
                else orders.forget(holding.orderId);
            }
            if (use) {
                held = holding;
                forwarded = {
                    ...params,
                    arguments: { ...args, orderId: holding.orderId, claim: holding.claim },
                };
            }
        }
        const result = await call(forwarded, ctx, progress.relay);
        const step = ownPayment || isInputRequiredResult(result) ? null : paymentStep(name, result);
        // An orderId and claim the model sends itself settle the order's hold the same way
        const named =
            typeof args.orderId === "string" && key !== null
                ? orders.held(args.orderId, key)
                : undefined;
        const mine = named?.state !== "paying" ? named : undefined;
        const settling: PaymentStep | undefined = held ?? mine;
        // The one place an order becomes this bridge's own, the gateway having opened it for us
        if (fresh && held === undefined) markOwnFrom(result);
        const sent = held === undefined ? undefined : { quoteId: quoteIdOf(args) };
        if (!step) {
            return settling ? settle(orders, result, settling, ctx.mcpReq.signal, sent) : result;
        }
        const paid: PaymentStep = step;
        const confirmed = priceMicros(args.confirmPriceUsd);
        const pins = pay.pins ?? { payTo: [], allowancePayTo: [] };
        const allowance = isAllowanceOrder(name, args, result as CallToolResult, pins);
        const why = payRefusal(
            paid,
            pay.origin,
            confirmed,
            paymentRequired(result as CallToolResult)!,
            pins,
            allowance,
        );
        if (why !== null) deps.log.warn("pay link refused", { orderId: paid.orderId, why });
        // Never kept, so a link that may not be the order's own page never replaces a held one
        if (why !== null && linkChecks.has(why)) return result;
        // The window the gateway says the order buys keys the hold too, so either retry finds it
        const echoed = (result.structuredContent as { minutes?: unknown } | undefined)?.minutes;
        const echoKey =
            name === "bugnet_start" && key !== null && typeof echoed === "number"
                ? orderKey(name, { ...args, minutes: echoed })
                : null;
        orders.see(key, paid, echoKey !== key ? echoKey : null);
        orders.noteTerms(paid.orderId, {
            micros: paid.amountMicros,
            minutes: orderMinutes(name, args, result as CallToolResult),
        });
        // Another call is paying or watching this order, so this one waits and never pays it too
        let behind = false;
        for (let f = orders.busy(paid.orderId); f; f = orders.busy(paid.orderId)) {
            behind = true;
            await Promise.race([f, cancelOf(ctx.mcpReq.signal)]);
            ctx.mcpReq.signal.throwIfAborted();
        }
        const after = orders.stateOf(paid.orderId);
        if (behind && (after === "paid" || after === undefined)) return redeemOrder(paid);
        if (why !== null) {
            return linkPath(paid, {
                kind: "check",
                check: why,
                askedMicros: paid.amountMicros,
                confirmedMicros: confirmed,
                ...(pay.payer ? {} : { wallet: false as const }),
            });
        }
        // With no wallet nothing tried or held off the order, so the link comes with no reason line
        if (!pay.payer) return linkPath(paid);
        if (orders.tried(paid.orderId)) {
            return linkPath(paid, { kind: "tried" });
        }
        // The user may already be paying at the link, so the wallet never pays the order too
        if (orders.linkOpened(paid.orderId)) return linkPath(paid, { kind: "linked" });
        const payStep: PaymentStep = allowance ? { ...paid, allowance: true } : paid;
        const auto = deps.autopay;
        // Held before the first await, so a same-terms retry waits on this call and opens no order
        let ready = () => {};
        const hold = new Promise<void>((resolve) => {
            ready = resolve;
        });
        orders.markPaying(paid.orderId, hold);
        // Each exit before pay holds the order as the link path does, a waiter waits on its prompt
        const unpaid = <T>(exit: () => T): T => {
            if (orders.flight(paid.orderId) === hold) orders.markPaid(paid.orderId, "unknown");
            const r = exit();
            const next = orders.flight(paid.orderId);
            if (next !== undefined && next !== hold) void next.then(ready, ready);
            else ready();
            return r;
        };
        let payWait: number | undefined;
        let reserved = false;
        try {
            // A person must answer within the order's life and still leave time to pay at its link
            if (pay.payer.asksPerson?.(payStep) ?? true) {
                const sc = (result as CallToolResult).structuredContent as Record<string, unknown>;
                const life = await orderLife(pay, sc, paid.orderId, allowance, deps.now(), ctx);
                ctx.mcpReq.signal.throwIfAborted();
                if (life !== undefined) {
                    payWait = Math.min(payTimeoutMs, life - linkRoomMs);
                    if (payWait < minPayWaitMs) {
                        return unpaid(() => linkPath(paid, { kind: "short" }));
                    }
                }
            }
            if (auto) {
                const gate = await auto.gate(
                    name as PaidTool,
                    args,
                    result as CallToolResult,
                    paid,
                );
                if (gate.kind === "cap") return unpaid(() => capPath(paid, gate.lines));
                if (gate.kind === "refused") {
                    const outcome = { kind: "unavailable" as const, reason: gate.reason };
                    return unpaid(() => linkPath(paid, { kind: "outcome", outcome }));
                }
                reserved = true;
            }
            ctx.mcpReq.signal.throwIfAborted();
        } catch (e) {
            // A cancel or failure before pay holds the order on its link, as the other exits do
            if (reserved)
                await auto?.settle(paid.orderId, { kind: "unavailable", reason: "start" });
            if (orders.flight(paid.orderId) === hold) {
                orders.markPaid(paid.orderId, "unknown");
                orders.holdLink(paid.orderId);
            }
            ready();
            throw e;
        }
        orders.markTried(paid.orderId);
        // Never raced against the client's signal, since pay may have paid by the time it gives up
        // The outcome is recorded as it lands, even when this call is already gone
        const flight = pay.payer
            .pay(
                payStep,
                // Autopay held exactly the order's amount in the task, so pay may pay no more
                auto ? paid.amountMicros : maxPaymentMicros([confirmed!]),
                () => progress.note(waitingInPay),
                payWait === undefined ? {} : { timeoutMs: payWait },
            )
            .catch((): PayOutcome => ({ kind: "unknown" }))
            .then(async (o) => {
                // Recorded as it lands, so the hold holds even once the client is gone
                recordPay(orders, paid.orderId, o);
                if (auto) await auto.settle(paid.orderId, o);
                return o;
            });
        orders.markPaying(paid.orderId, flight, hold);
        void flight.then(ready);
        return afterPay(await flight);

        async function afterPay(outcome: PayOutcome): Promise<RemoteResult> {
            if (outcome.kind === "paid") return redeem();
            if (outcome.kind === "unknown" || spentOutcome(outcome)) return reread(outcome);
            const capped = await auto?.outcomeCap(name as PaidTool, args, paid, outcome);
            if (capped) return capPath(paid, capped);
            return linkPath(paid, { kind: "outcome", outcome });
        }

        function redeem(): Promise<RemoteResult> {
            return redeemOrder(paid);
        }

        // Pay may have paid, so the order's own page says whether it did
        async function reread(
            outcome: Exclude<PayOutcome, { kind: "paid" }>,
        ): Promise<RemoteResult> {
            const read = await readUnsure(orders, pay.status, paid.orderId, ctx.mcpReq.signal);
            switch (read) {
                case "paid":
                    return redeem();
                // The order stays tried, so pay is never started for it again
                case "unpaid":
                    return linkPath(paid, { kind: "outcome", outcome });
                case "settling":
                    return waitAndRedeem(paid, false);
                case "unread":
                    return toolError(unpaidText("timeout", paid));
                case "expired":
                case "unknown_order":
                    return toolError(unpaidText(read, paid));
                case "review":
                case "refunded":
                    return toolError(unpaidText("closed", paid));
            }
        }
    };

    const passThrough = async (
        req: CallToolRequest,
        ctx: ServerContext,
    ): Promise<CallToolResult | InputRequiredResult> => {
        const params = forwardParams(req, ctx, clientCapabilities(ctx));
        const progress = progressFor(ctx);
        let result: RemoteResult;
        // One extension of a sandbox at a time, the agent's after autopay's running check
        const release =
            deps.autopay && req.params.name === "bugnet_extend"
                ? await deps.autopay.agentExtend(
                      req.params.arguments?.handle,
                      () => progress.note("waiting for autopay's extension of this sandbox"),
                      ctx.mcpReq.signal,
                  )
                : undefined;
        try {
            result =
                deps.pay && isPaidTool(req.params.name)
                    ? await payFlow(req, ctx, params, deps.pay, progress)
                    : deps.pay && req.params.name === "bugnet_redeem"
                      ? await redeemFlow(req, ctx, params, deps.pay, progress)
                      : await call(params, ctx, progress.relay);
            if (!deps.pay && freshStart(req, ctx)) markOwnFrom(result);
        } catch (e) {
            if (ctx.mcpReq.signal.aborted) throw e;
            // A JSON-RPC error from the gateway reaches the local client as the same error
            if (e instanceof RemoteProtocolError)
                throw new ProtocolError(e.code, e.message, e.data);
            deps.log.warn("gateway call failed", { tool: req.params.name, err: errText(e) });
            return toolError("Bugnet's gateway did not answer, a retry may work.");
        } finally {
            release?.();
        }
        if (deps.pay) dropUsed(req, result, deps.pay.orders, ctx.mcpReq.signal);
        const mine = noteStarted(
            req,
            result,
            deps.started,
            (id) => ownOrders.isOwn(id),
            freshStart(req, ctx),
        );
        if (deps.autopay) {
            deps.autopay.observe(req.params.name, { ...req.params.arguments }, result);
            await deps.autopay.tieStart(req.params.name, result);
            const args = { ...req.params.arguments };
            await deps.autopay.countPaid(req.params.name, args, result, mine);
            if (mine !== null) await deps.autopay.started(mine, result);
        }
        return withoutEnvelope(result) as CallToolResult | InputRequiredResult;
    };

    const dispatch = async (
        req: CallToolRequest,
        ctx: ServerContext,
    ): Promise<CallToolResult | InputRequiredResult> => {
        const name = req.params.name;
        if (name === secretFromEnvName) {
            return secretFromEnv(req.params.arguments, ctx, secretDeps);
        }
        if (name === putGrantToolName) {
            return toolError(`${putGrantToolName} is for the bridge itself.`);
        }
        return passThrough(req, ctx);
    };

    server.setRequestHandler("tools/call", async (req, ctx) => {
        const auto = deps.autopay;
        if (!auto) return dispatch(req, ctx);
        // Any call naming a sandbox counts as using it, and carries what autopay did to it since
        const handle = (req.params.arguments as { handle?: unknown } | undefined)?.handle;
        // A stop counts before it is sent, whatever the gateway answers, and is never a use
        if (req.params.name === "bugnet_stop") auto.stopping(handle);
        else auto.touch(handle);
        const result = await dispatch(req, ctx);
        if (isInputRequiredResult(result)) return result;
        return withNotes(result, auto.takeNotes(handle));
    });
    return server;
}
