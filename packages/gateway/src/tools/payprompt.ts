// The pay link as a URL prompt the client shows mid-call, held open until the payment lands
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { usd } from "../money.ts";
import type { AwaitingPayment, OrderKind, OrderResult } from "../payments/port.ts";
import { extendToolCall, toolCallSignal } from "../request.ts";
import { withProgress, type Deps } from "./common.ts";

// The pause between two looks at an order the user is paying
export const payLookMs = 3_000;
// What one look at the order may take, after which the next look tries again
export const lookMs = 10_000;
// Payments' unpaid_ttl and unpaid_allowance_order_ttl, for answers that name no expiry
const orderLifeMs = 15 * 60_000;
const allowanceOrderLifeMs = 5 * 60_000;
// Over one tool budget, so the looks after the prompt closes still find the order open
export const expiryMarginMs = 60_000;
// Payments' settle_grace and one deposit check, before an expired order with a deposit is decided
export const decideMs = 90_000;

// The amount of the first x402 option, read without trusting the payload's shape
function stepPrice(r: AwaitingPayment): string | null {
    const first: unknown = r.paymentRequired.accepts[0];
    if (typeof first !== "object" || first === null) return null;
    const amount = (first as { amount?: unknown }).amount;
    return typeof amount === "string" && /^[0-9]{1,15}$/.test(amount) ? usd(BigInt(amount)) : null;
}

// The line that names the price and the link, for prompts and progress notes
export function payLine(r: AwaitingPayment): string {
    const price = stepPrice(r);
    return price ? `Pay ${price} USDC here: ${r.payUrl}` : `Pay here: ${r.payUrl}`;
}

// A prompt shown again for the same order is a new elicitation, so each showing has its own id
export function promptId(orderId: string): string {
    return `bugnet-pay-${orderId}-${randomBytes(4).toString("hex")}`;
}

const purposes: Readonly<Record<OrderKind, string>> = {
    start: "to start your Bugnet sandbox",
    extend: "to add time to your Bugnet sandbox",
    allowance: "to fund x402 calls in your Bugnet sandbox",
};

// Payments' word on what the order buys, the calling tool's only when Payments sends none
export function orderKind(order: AwaitingPayment, kind: OrderKind | null): OrderKind | null {
    const k: unknown = order.kind ?? kind;
    return typeof k === "string" && Object.hasOwn(purposes, k) ? (k as OrderKind) : null;
}

export function promptMessage(order: AwaitingPayment, kind: OrderKind | null): string {
    const price = stepPrice(order);
    const k = orderKind(order, kind);
    const what = k ? purposes[k] : "for your Bugnet sandbox";
    return `Pay ${price ? `${price} USDC` : "in USDC"} ${what}`;
}

// An order that carries an allowance lives the shorter life, as may one whose allowance is unknown
export function orderLife(order: AwaitingPayment, kind: OrderKind | null): number {
    const k = orderKind(order, kind);
    const plain = k === "extend" || (k === "start" && order.allowanceMicros === 0);
    return plain ? orderLifeMs : allowanceOrderLifeMs;
}

const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

// When Payments says the order stops being payable, null when it names no readable time
export function orderExpiry(order: AwaitingPayment): number | null {
    const at: unknown = order.expiresAt;
    if (typeof at !== "string" || !isoUtc.test(at)) return null;
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? ms : null;
}

// How long a prompt may stay open, a margin before the order lapses and never past pay_wait
export function promptWait(
    order: AwaitingPayment,
    kind: OrderKind | null,
    payWaitMs: number,
    nowMs: number,
): number {
    const end = orderExpiry(order);
    // Without Payments' expiry the order's age is unknown, so only its whole life bounds it
    const left = end !== null ? end - nowMs : orderLife(order, kind);
    return Math.max(0, Math.min(payWaitMs, left - expiryMarginMs));
}

function awaitingPayment(order: OrderResult): boolean {
    return (
        order.status === "payment_required" ||
        (order.status === "refused" && order.reason === "settling")
    );
}

// A stateless call's server never saw initialize, where the client declared URL prompts
function trustUrlPrompts(server: McpServer): void {
    const s = server.server as unknown as { _clientCapabilities?: Record<string, unknown> };
    s._clientCapabilities = { ...s._clientCapabilities, elicitation: { url: {} } };
}

function showPrompt(ctx: ServerContext, order: AwaitingPayment, id: string, message: string): void {
    // The answer goes to another stateless call, so only the payment itself is waited on
    // eslint-disable-next-line test-honesty/no-empty-catch -- the order watch goes on without it
    ctx.mcpReq
        .send({
            method: "elicitation/create",
            params: { mode: "url", elicitationId: id, url: order.payUrl, message },
        })
        .catch(() => {});
}

// Closes the client's prompt, which otherwise waits for this word after the user opened the link
async function closePrompt(server: McpServer, ctx: ServerContext, id: string): Promise<void> {
    trustUrlPrompts(server);
    await ctx.mcpReq
        .notify({
            method: "notifications/elicitation/complete",
            params: { elicitationId: id },
        })
        .catch(() => {});
}

// Looks at the order every few seconds while still holds for Payments' latest answer
async function lookWhile(
    deps: Deps,
    ctx: ServerContext,
    first: OrderResult,
    look: { orderId: string; claim: string; note: string },
    still: (current: OrderResult) => boolean,
): Promise<OrderResult> {
    const pause =
        deps.sleep ??
        ((ms: number, signal: AbortSignal | undefined) =>
            sleep(ms, undefined, signal ? { signal } : {}));
    const ask = () =>
        deps.payments.order(
            { orderId: look.orderId, claim: look.claim },
            AbortSignal.timeout(lookMs),
        );
    let current = first;
    await withProgress(
        ctx,
        look.note,
        async () => {
            while (still(current)) {
                const signal = toolCallSignal();
                if (signal?.aborted) break;
                try {
                    await pause(payLookMs, signal);
                } catch {
                    break;
                }
                try {
                    current = await ask();
                } catch {
                    // Payments answering slowly is no answer, so the next look tries again
                }
            }
        },
        { now: true },
    );
    return current;
}

// The progress note once an order can no longer be paid, so no one is asked to pay it late
function confirmNote(orderId: string): string {
    return `waiting for Bugnet to confirm order ${orderId}`;
}

// Shows the pay link as a prompt and looks at the order until it is paid, refused or out of time
export async function waitWithPrompt(
    deps: Deps,
    server: McpServer,
    ctx: ServerContext,
    order: AwaitingPayment,
    claim: string,
    kind: OrderKind | null,
): Promise<OrderResult> {
    const wait = promptWait(order, kind, deps.config.limits.pay_wait, deps.now());
    extendToolCall(wait + deps.config.limits.tool_budget);
    const id = promptId(order.orderId);
    showPrompt(ctx, order, id, promptMessage(order, kind));
    const until = deps.now() + wait;
    const look = { orderId: order.orderId, claim, note: payLine(order) };
    const current = await lookWhile(
        deps,
        ctx,
        order,
        look,
        (o) => awaitingPayment(o) && deps.now() < until,
    );
    await closePrompt(server, ctx, id);
    // What follows the payment gets a whole tool budget of its own
    extendToolCall(deps.config.limits.tool_budget);
    return current;
}

// Watches an order too near its expiry for a prompt, with no prompt, until Payments decides it
export async function watchOrder(
    deps: Deps,
    ctx: ServerContext,
    order: AwaitingPayment,
    claim: string,
    end: number,
): Promise<OrderResult> {
    const until = end + decideMs;
    extendToolCall(Math.max(0, until - deps.now()) + deps.config.limits.tool_budget);
    const look = { orderId: order.orderId, claim };
    const open = await lookWhile(
        deps,
        ctx,
        order,
        { ...look, note: payLine(order) },
        (o) => awaitingPayment(o) && deps.now() < end,
    );
    const current = await lookWhile(
        deps,
        ctx,
        open,
        { ...look, note: confirmNote(order.orderId) },
        (o) => awaitingPayment(o) && deps.now() < until,
    );
    extendToolCall(deps.config.limits.tool_budget);
    return current;
}

// Holds a redeem whose order Payments is still deciding, which may be a payment or a lapsed order
export async function holdSettling(
    deps: Deps,
    ctx: ServerContext,
    first: OrderResult,
    orderId: string,
    claim: string,
): Promise<OrderResult> {
    const until = deps.now() + decideMs;
    extendToolCall(decideMs + deps.config.limits.tool_budget);
    const current = await lookWhile(
        deps,
        ctx,
        first,
        { orderId, claim, note: confirmNote(orderId) },
        (o) => o.status === "refused" && o.reason === "settling" && deps.now() < until,
    );
    extendToolCall(deps.config.limits.tool_budget);
    return current;
}
