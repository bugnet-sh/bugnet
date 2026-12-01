// Finishes an order paid outside the MCP client, keeping nothing between calls
import { setTimeout as sleep } from "node:timers/promises";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { X402ServiceInfo } from "../gen/bugnet/router/v1/router_pb.ts";
import type {
    AwaitingPayment,
    ClaimOrderRequest,
    OrderKind,
    OrderResult,
    PaidAllowanceOrder,
} from "../payments/port.ts";
import { takesUrlPrompts, toolCallSignal, withToolCall } from "../request.ts";
import { GatewayError } from "../router.ts";
import { QuoteError, verifyQuote, type QuoteClaims } from "../quote.ts";
import { indexOf } from "../x402/index.ts";
import {
    buildView,
    paidOrderRefusal,
    paidRetryUnreachable,
    withOrder,
    withRefusal,
    x402Fail,
    x402Lines,
} from "../x402/render.ts";
import {
    enableRequestId,
    enableServices,
    enableWaitMs,
    hasOwnReason,
    viewChanges,
} from "../x402/router.ts";
import { readTerms } from "../x402/terms.ts";
import {
    Budget,
    failedKinds,
    failure,
    handleHash,
    handleInput,
    handleTag,
    ok,
    sandboxFailure,
    withProgress,
    type Deps,
    type Register,
} from "./common.ts";
import { extendPaid } from "./extend.ts";
import {
    claimInput,
    paymentRequiredResult,
    refusalError,
    retryCall,
    type OrderTool,
    type PaymentStepContext,
    type RetryWith,
} from "./orders.ts";
import {
    decideMs,
    expiryMarginMs,
    holdSettling,
    lookMs as payLookTimeoutMs,
    orderExpiry,
    orderKind,
    payLine,
    payLookMs,
    promptWait,
    waitWithPrompt,
    watchOrder,
} from "./payprompt.ts";
import { placeReserveMs, startPaid } from "./sandbox.ts";

export const redeemInput = z.object({
    orderId: z.string().max(200).describe("orderId from the payment step"),
    claim: claimInput.describe("claim from the payment step"),
    quoteId: z
        .string()
        .max(200)
        .optional()
        .describe("the quoteId bugnet_start was called with, for a new sandbox"),
    handle: handleInput.optional().describe("the sandbox's handle, for an order that adds time"),
});

// The redeem's own words for an error that names its order, so a client reading fields gets it
function orderError(orderId: string, text: string): GatewayError {
    return new GatewayError("invalid", text, null, null, { orderId });
}

// The pause between two looks at an order that waits for its payment
const lookEveryMs = 5_000;
// The least time a look at the order gets, as bugnet_start leaves for its own order call
const lookMs = 5_000;

function settling(order: OrderResult): boolean {
    return order.status === "refused" && order.reason === "settling";
}

function awaitingPayment(order: OrderResult): boolean {
    return order.status === "payment_required" || settling(order);
}

// Looks at the order again while it is still waiting, until the call's budget runs low
async function waitForPayment(
    deps: Deps,
    ctx: ServerContext,
    first: OrderResult,
    look: () => Promise<OrderResult>,
    budget: Budget,
    reserveMs: number,
    waiting: (order: OrderResult) => boolean,
): Promise<OrderResult> {
    const tool = toolCallSignal();
    const pause =
        deps.sleep ??
        ((ms: number, signal: AbortSignal | undefined) =>
            sleep(ms, undefined, signal ? { signal } : {}));
    // The look count caps the wait too, so a stopped clock cannot keep it going
    const most = Math.ceil(deps.config.limits.tool_budget / lookEveryMs);
    // Clients show the note under the running call, so the pay link stays in sight while it waits
    const note = first.status === "payment_required" ? payLine(first) : "waiting for the payment";
    return withProgress(
        ctx,
        note,
        async () => {
            let order = first;
            for (let n = 0; n < most && waiting(order); n++) {
                if (tool?.aborted || budget.left() < lookEveryMs + lookMs + reserveMs) break;
                try {
                    await pause(lookEveryMs, tool);
                } catch {
                    break;
                }
                order = await look();
            }
            return order;
        },
        { now: true },
    );
}

// Enables a paid allowance's services from the stored answer, as the budget tool's paid retry does
async function redeemAllowance(
    deps: Deps,
    ctx: ServerContext,
    handle: string,
    order: PaidAllowanceOrder,
    claim: string,
    budget: Budget,
): Promise<CallToolResult> {
    const id = order.orderId;
    const terms = await readTerms(deps, budget.signal(3_000));
    if (terms === null) {
        throw paidRetryUnreachable("x402", "bugnet_redeem", id, { claim, handle: true });
    }
    let services: X402ServiceInfo[];
    try {
        services = await enableServices(
            deps,
            {
                handle,
                ...viewChanges(order.x402),
                requestId: enableRequestId(ctx, ["x402-redeem", id]),
                waitActive: true,
            },
            budget.signal(enableWaitMs),
        );
    } catch (e) {
        if (hasOwnReason(e, "NOT_READY")) {
            throw withRefusal(
                x402Fail("paidRefused", "x402", {
                    reason: "sandbox_ended",
                    refundPending: true,
                    amountMicros: order.amountMicros,
                }),
                id,
                "sandbox_ended",
            );
        }
        // No refusal word, so a client keeps the order whose retry by claim enables it for free
        throw withOrder(
            x402Fail("paidNotEnabled", "x402", { amountMicros: order.allowanceMicros }),
            id,
        );
    }
    const view = buildView({
        account: order.x402,
        feeDue: false,
        router: services,
        refusals: [],
        terms,
        index: indexOf(deps),
    });
    return ok(x402Lines(view, { firstUse: order.firstUse, terms }).join("\n"), {
        handle,
        orderId: id,
        firstUse: order.firstUse,
        x402: view,
    });
}

export interface RedeemArgs {
    orderId: string;
    claim: string;
    quoteId?: string | undefined;
    handle?: string | undefined;
}

export interface RedeemOptions {
    // Waits for an unpaid order to be paid, which a call that held a pay prompt has done
    wait: boolean;
    prompt?: PaymentStepContext["prompt"];
    // The paid tool whose call this finishes, left out for bugnet_redeem's own call
    origin?: OrderTool;
    // The paid tool that makes an order of this kind, for a refusal that asks for a new one
    maker?: OrderTool;
    // Payments' expiry after a prompt, watch or hold, null when unknown, absent on a plain redeem
    expiry?: number | null;
    // The window a bugnet_start call ordered, which the paid answer must hold
    minutes?: number;
}

const toolKinds: Readonly<Record<OrderTool, OrderKind | null>> = {
    bugnet_start: "start",
    bugnet_extend: "extend",
    bugnet_x402_budget: "allowance",
    bugnet_redeem: null,
};

const makers: Readonly<Record<OrderKind, OrderTool>> = {
    start: "bugnet_start",
    extend: "bugnet_extend",
    allowance: "bugnet_x402_budget",
};

// An answer that may come from a lapsed order, never called a payment nor offered to be paid
function unsureOrder(orderId: string, again: string, claim: string, settling: boolean) {
    return new GatewayError(
        "unavailable",
        `redeem: Bugnet is still checking whether order ${orderId} was paid. Call ${again} in a ` +
            "minute: it finishes the order if a payment landed, or answers that the order " +
            "expired unpaid. Do not pay this order again until bugnet_redeem answers",
        null,
        null,
        { orderId, claim, ...(settling ? { refusal: "settling" } : {}) },
    );
}

// A client that shows a pushed URL prompt gets the link as one, unless the call carried a payment
export function promptsForPay(payment: unknown, claim: string | undefined): claim is string {
    return payment === undefined && claim !== undefined && takesUrlPrompts();
}

// Shows the pay prompt, waits for the payment and finishes the order in the same call
export async function redeemWithPrompt(
    deps: Deps,
    server: McpServer,
    ctx: ServerContext,
    order: AwaitingPayment,
    args: RedeemArgs,
    tool: OrderTool,
    minutes?: number,
): Promise<CallToolResult> {
    const kind = orderKind(order, toolKinds[tool]);
    const from = {
        ...(tool !== "bugnet_redeem" ? { origin: tool } : {}),
        ...(kind ? { maker: makers[kind] } : {}),
        ...(minutes !== undefined ? { minutes } : {}),
    };
    const end = orderExpiry(order);
    const wait = promptWait(order, toolKinds[tool], deps.config.limits.pay_wait, deps.now());
    if (wait === 0 && end !== null) {
        // Too little life is left for a prompt, so the call holds until Payments decides the order
        await watchOrder(deps, ctx, order, args.claim, end);
        return redeemOrder(deps, server, ctx, args, { wait: false, ...from, expiry: end });
    }
    const until = deps.now() + wait;
    await waitWithPrompt(deps, server, ctx, order, args.claim, toolKinds[tool]);
    const later: RedeemOptions = { wait: false, ...from, expiry: end };
    if (toolCallSignal()?.aborted && watchedAfterAbort.has(tool)) {
        // The agent never got this order's claim, so the gateway applies a payment that lands
        watchAborted(deps, server, ctx, args, until, later);
        return paymentRequiredResult(order, {
            tool: "bugnet_redeem",
            sentOrderId: args.orderId,
            sentClaim: args.claim,
            withHandle: true,
            prompt: "shown",
            origin: tool,
        });
    }
    return redeemOrder(deps, server, ctx, args, { ...later, prompt: "shown" });
}

// A start nobody knows of only wastes money, so only paid additions to a sandbox are watched
const watchedAfterAbort: ReadonlySet<OrderTool> = new Set(["bugnet_extend", "bugnet_x402_budget"]);

// Orders a watcher follows after their prompt's call went away, with the latest prompt's close
const abortedOrders = new Map<string, { until: number }>();

// How a watcher's apply of a paid order ended, for one look in the logs
function applyOutcome(done: CallToolResult): "applied" | "refused_refunded" | "retry" | "stop" {
    if (!done.isError) return "applied";
    const kind = failedKinds.get(done);
    // A lost or slow answer, or services not enabled yet, clears on a retry by the same token
    if (kind === "unavailable" || kind === "timeout") return "retry";
    const refusal = (done.structuredContent as { refusal?: unknown } | undefined)?.refusal;
    return refusal !== undefined ? "refused_refunded" : "stop";
}

// Looks until the prompt closes or Payments decides a confirming payment, applies it if paid
function watchAborted(
    deps: Deps,
    server: McpServer,
    ctx: ServerContext,
    args: RedeemArgs,
    until: number,
    later: RedeemOptions,
): void {
    const id = args.orderId;
    const running = abortedOrders.get(id);
    if (running) {
        running.until = Math.max(running.until, until);
        return;
    }
    const watch = { until };
    abortedOrders.set(id, watch);
    const pause =
        deps.sleep ??
        ((ms: number, signal: AbortSignal | undefined) =>
            sleep(ms, undefined, signal ? { signal } : {}));
    const end = typeof later.expiry === "number" ? later.expiry : null;
    // As the call itself, a payment still confirming is followed until Payments decides it
    const settleBound = () =>
        end !== null ? end + decideMs : watch.until + expiryMarginMs + decideMs;
    const follow = async (): Promise<string> => {
        let settling = false;
        for (;;) {
            let current: OrderResult | null = null;
            try {
                current = await deps.payments.order(
                    { orderId: id, claim: args.claim },
                    AbortSignal.timeout(payLookTimeoutMs),
                );
            } catch {
                // Payments answering slowly is no answer, so the next look tries again
            }
            if (current?.status === "paid") return applyPaid();
            if (current !== null && !awaitingPayment(current)) return "refused";
            if (current !== null) settling = current.status === "refused";
            if (deps.now() >= (settling ? settleBound() : watch.until)) {
                return settling ? "settling" : "unpaid";
            }
            await pause(payLookMs, undefined);
        }
    };
    // The order is redeemed from here, so a retry within the token's life applies it at most once
    const applyPaid = async (): Promise<string> => {
        const stop = Math.min(watch.until, deps.now() + deps.config.payments.order_token_ttl);
        for (;;) {
            const outcome = applyOutcome(await redeemOrder(deps, server, ctx, args, later));
            if (outcome === "applied" || outcome === "refused_refunded") return outcome;
            if (outcome === "stop" || deps.now() >= stop) return "not_confirmed";
            await pause(payLookMs, undefined);
        }
    };
    // A fresh call scope, since router calls and the extension's check stop on the aborted signal
    void withToolCall(new AbortController().signal, follow)
        .catch(() => "failed")
        .then((outcome) => {
            abortedOrders.delete(id);
            deps.log.info("aborted pay prompt watched", {
                orderId: id,
                ...(args.handle !== undefined ? { handle: handleTag(args.handle) } : {}),
                outcome,
            });
        });
}

// Finishes an order by its claim, for bugnet_redeem and for a paid tool that showed a pay prompt
export async function redeemOrder(
    deps: Deps,
    server: McpServer,
    ctx: ServerContext,
    args: RedeemArgs,
    opts: RedeemOptions = { wait: true },
): Promise<CallToolResult> {
    const { orderId, claim, quoteId, handle } = args;
    try {
        let claims: QuoteClaims | undefined;
        if (quoteId !== undefined) {
            try {
                claims = verifyQuote(deps.config.secrets.quoteKey, quoteId, deps.now(), {
                    allowExpired: true,
                });
            } catch (e) {
                if (!(e instanceof QuoteError)) throw e;
                throw new GatewayError(
                    "invalid",
                    `${e.message}. Keep orderId "${orderId}" and claim "${claim}" on the ` +
                        "next bugnet_redeem, so the order is not paid twice",
                );
            }
        }
        const budget = new Budget(deps);
        // Keeps EnableX402's wait for an allowance, which an extension fits in too
        const reserve = handle !== undefined ? enableWaitMs : placeReserveMs;
        const request: ClaimOrderRequest = {
            orderId,
            claim,
            ...(handle !== undefined ? { handleSha256: handleHash(handle) } : {}),
        };
        // After a pay prompt the agent never saw the claim, so every retry names it
        const retry: RetryWith = {
            claim,
            ...(quoteId !== undefined ? { quoteId } : {}),
            ...(handle !== undefined ? { handle: true } : {}),
        };
        const again = retryCall("bugnet_redeem", orderId, retry);
        // When the last answer came, which tells a payment from a lapsed order near the expiry
        let answeredAt = deps.now();
        const look = async (): Promise<OrderResult> => {
            try {
                const answer = await deps.payments.order(request, budget.signal(30_000, reserve));
                answeredAt = deps.now();
                return answer;
            } catch {
                // A redeem is a retry by claim, so the user may have paid
                throw new GatewayError(
                    "unavailable",
                    `redeem: Bugnet could not check order ${orderId} right now. Call ${again} ` +
                        "in a minute, and do not pay again",
                    null,
                    null,
                    { orderId, claim },
                );
            }
        };
        let order = await look();
        if (opts.wait && order.status === "payment_required") {
            // The prompt is shown again, so the user who missed or closed it gets the link back
            if (takesUrlPrompts()) {
                return await redeemWithPrompt(deps, server, ctx, order, args, "bugnet_redeem");
            }
            order = await waitForPayment(deps, ctx, order, look, budget, reserve, awaitingPayment);
        } else if (opts.prompt && settling(order)) {
            // A payment that landed as the prompt closed is finished in the same call
            order = await waitForPayment(deps, ctx, order, look, budget, reserve, settling);
        } else if (opts.wait && settling(order) && takesUrlPrompts()) {
            // Payments is deciding a payment or a lapsed order whose pay page was opened
            await holdSettling(deps, ctx, order, orderId, claim);
            return await redeemOrder(deps, server, ctx, args, { wait: false, expiry: null });
        }
        const pastExpiry = typeof opts.expiry === "number" && answeredAt >= opts.expiry;
        // Settling is a payment only when Payments named an expiry and answered before it
        const unsure = opts.wait || opts.expiry === null || pastExpiry;
        if (order.status === "payment_required") {
            if (pastExpiry) {
                throw unsureOrder(order.orderId, again, claim, false);
            }
            return paymentRequiredResult(order, {
                tool: "bugnet_redeem",
                sentOrderId: orderId,
                sentClaim: claim,
                ...(quoteId !== undefined ? { quoteId } : {}),
                withHandle: handle !== undefined,
                ...(opts.prompt ? { prompt: opts.prompt } : {}),
                ...(opts.origin ? { origin: opts.origin } : {}),
            });
        }
        if (order.status === "refused") {
            const paid = paidOrderRefusal(order, quoteId !== undefined ? "start" : "x402", orderId);
            if (paid) throw paid;
            if (unsure && settling(order)) {
                throw unsureOrder(order.orderId ?? orderId, again, claim, true);
            }
            // Newer Payments names the stored order's kind, older Payments leaves the generic text
            const kind = order.kind;
            const named =
                kind !== undefined && Object.hasOwn(makers, kind) ? makers[kind] : undefined;
            const origin = opts.maker ?? opts.origin ?? named;
            throw refusalError(order, "redeem", "bugnet_redeem", {
                sentOrderId: orderId,
                handleSent: handle !== undefined,
                retry,
                ...(origin ? { origin } : {}),
            });
        }
        const id = order.orderId;
        if (order.kind === "allowance") {
            if (handle === undefined) {
                throw orderError(
                    id,
                    `redeem: order ${id} is paid and adds x402 allowance to a sandbox. ` +
                        "Call bugnet_x402_budget with that sandbox's handle, the same " +
                        `amountUsd and confirmPriceUsd, orderId "${id}" and claim ` +
                        `"${claim}"`,
                );
            }
            if (order.handleSha256 !== handleHash(handle)) {
                throw orderError(
                    id,
                    `redeem: order ${id} is not for that sandbox, check the handle`,
                );
            }
            return await redeemAllowance(deps, ctx, handle, order, claim, budget);
        }
        if (order.kind === "start") {
            if (!claims) {
                throw orderError(
                    id,
                    `redeem: order ${id} is paid and starts a new sandbox. Call ` +
                        `bugnet_redeem again with orderId "${id}", claim "${claim}" and ` +
                        "quoteId, the quoteId bugnet_start was called with",
                );
            }
            return await startPaid(deps, ctx, claims, order, budget, {
                retry: retryCall("bugnet_redeem", id, {
                    claim,
                    ...(quoteId ? { quoteId } : {}),
                }),
                minutes: opts.minutes,
            });
        }
        if (handle === undefined) {
            throw orderError(
                id,
                `redeem: order ${id} is paid and adds time to a sandbox. Call ` +
                    "bugnet_extend with that sandbox's handle, the same packageId and " +
                    `confirmPriceUsd, orderId "${id}" and claim "${claim}"`,
            );
        }
        if (order.handleSha256 !== handleHash(handle)) {
            throw orderError(id, `redeem: order ${id} is not for that sandbox, check the handle`);
        }
        return await extendPaid(deps, handle, order, budget, {
            minutes: null,
            retry: retryCall("bugnet_redeem", id, { claim, handle: true }),
        });
    } catch (e) {
        return handle !== undefined
            ? await sandboxFailure(deps, handle, e, "redeem")
            : failure(e, "redeem");
    }
}

export const registerRedeemTool: Register = (server, deps) => {
    server.registerTool(
        "bugnet_redeem",
        {
            title: "Redeem a Bugnet order (free)",
            description:
                "Finishes an order the user paid at its pay link, at no extra cost: starts the " +
                "sandbox, or adds the time to one. Pass the orderId and claim from the payment " +
                "step, plus the quoteId for a new sandbox or the handle for more time. Call it " +
                "right after showing the pay link, without waiting for the user, since it " +
                "waits for the payment.",
            inputSchema: redeemInput,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
            // The wallet signature was the payment approval, so this tool asks for none
        },
        async (args, ctx) => redeemOrder(deps, server, ctx, args),
    );
};
