// Pays an order with the pay CLI, started with flags that refuse any other origin, network or amount
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { CallToolResult } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };
import type { Log } from "./log.ts";
import { paymentRequired, type X402PaymentRequired } from "./payment.ts";

export const payTimeoutMs = 300_000;
export const progressEveryMs = 5_000;
// Bounds pay's connect and its tool listing
export const payStartTimeoutMs = 15_000;

export type PaidTool = "bugnet_start" | "bugnet_extend" | "bugnet_x402_budget";
export const paidTools: readonly PaidTool[] = [
    "bugnet_start",
    "bugnet_extend",
    "bugnet_x402_budget",
];

export interface PaymentStep {
    tool: PaidTool;
    orderId: string;
    claim: string;
    payUrl: string;
    amountMicros: number;
    // Set when the order funds an x402 allowance, which the key signer pays only when allowed
    allowance?: true;
}

// Bugnet's wallets as the fixed settings file pins them, empty when it pins none
export interface PayPins {
    payTo: readonly string[];
    allowancePayTo: readonly string[];
}

// The only network and asset the bridge pays, checked here since pay may run without its limits
export const solanaMainnet = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// pay 0.29.0 refuses every payment with this once a limit flag is set, before anything is signed
const networkBug = /MCP permission denied: invalid Solana network/;

const orderIdPattern = /^[A-Za-z0-9_-]{1,200}$/;
const claimPattern = /^[A-Za-z0-9_-]{43}$/;
const amountPattern = /^\d{1,15}$/;

export function isPaidTool(tool: string): tool is PaidTool {
    return (paidTools as readonly string[]).includes(tool);
}

export function paymentStep(tool: string, result: CallToolResult): PaymentStep | null {
    if (!isPaidTool(tool)) return null;
    const required = paymentRequired(result);
    if (!required) return null;
    const s = result.structuredContent as Record<string, unknown>;
    const { orderId, claim, payUrl } = s;
    if (typeof orderId !== "string" || !orderIdPattern.test(orderId)) return null;
    if (typeof claim !== "string" || !claimPattern.test(claim)) return null;
    if (typeof payUrl !== "string" || !URL.canParse(payUrl)) return null;
    const first = required.accepts[0] as { amount?: unknown } | undefined;
    if (typeof first?.amount !== "string" || !amountPattern.test(first.amount)) return null;
    return { tool, orderId, claim, payUrl, amountMicros: Number(first.amount) };
}

// Integer arithmetic only, so a price is never off by a float's rounding
export function priceMicros(confirmPriceUsd: unknown): number | null {
    if (typeof confirmPriceUsd !== "string") return null;
    const m = /^\$?(\d{1,9})(?:\.(\d{1,6}))?$/.exec(confirmPriceUsd);
    if (!m) return null;
    return Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0"));
}

export function usdText(micros: number): string {
    const whole = Math.floor(micros / 1_000_000);
    const frac = String(micros % 1_000_000)
        .padStart(6, "0")
        .replace(/0+$/, "")
        .padEnd(2, "0");
    return `$${whole}.${frac}`;
}

export function maxPaymentMicros(pricesMicros: readonly number[]): number {
    if (pricesMicros.length === 0) throw new RangeError("no prices");
    return Math.max(...pricesMicros);
}

export function payArgs(origin: string, maxMicros: number): string[] {
    return [
        "mcp",
        "--allow-origin",
        origin,
        "--allow-network",
        "mainnet",
        "--max-payment",
        usdText(maxMicros),
    ];
}

// Drops PAY_ variables and NO_DNA, which loosen pay's limits, and the key signer's wallet_env key
export function payEnv(
    env: NodeJS.ProcessEnv,
    walletEnv: string | null = null,
): Record<string, string> {
    const wallet = walletEnv?.toUpperCase();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        if (typeof v !== "string" || /^PAY_/i.test(k) || k === "NO_DNA") continue;
        if (k.toUpperCase() === wallet) continue;
        out[k] = v;
    }
    return out;
}

// Read from the order's own data, never from the tool name alone: a call may name an allowance
// order by its orderId, and Payments asks an allowance order to pay its allowance wallet
export function isAllowanceOrder(
    tool: string,
    args: Record<string, unknown>,
    result: CallToolResult,
    pins: PayPins,
): boolean {
    if (tool === "bugnet_x402_budget") return true;
    const s = (result.structuredContent ?? {}) as Record<string, unknown>;
    if (s.kind === "allowance") return true;
    // Anything but a plain 0 counts, so a malformed field never makes an allowance look like time
    if (s.allowanceMicros !== undefined && s.allowanceMicros !== 0) return true;
    if (args.x402 !== undefined || args.allowanceUsd !== undefined) return true;
    const payTo = (paymentRequired(result)?.accepts[0] as { payTo?: unknown } | undefined)?.payTo;
    return typeof payTo === "string" && pins.allowancePayTo.includes(payTo);
}

// Which part of the link is not the order's own page on the pay origin, or null when none is
export function payLinkRefusal(
    step: Pick<PaymentStep, "orderId" | "payUrl">,
    origin: string,
): "origin" | "path" | null {
    const url = new URL(step.payUrl);
    if (url.origin !== origin || url.username !== "" || url.password !== "") return "origin";
    if (url.pathname !== `/o/${step.orderId}` || url.search !== "" || url.hash !== "") {
        return "path";
    }
    return null;
}

// Returns the first check that fails, in the order origin, path, memo, pay_to, price. An
// allowance pays Bugnet's allowance wallet, so pay_to never pins it; allowance_pay_to does when set
export function payRefusal(
    step: PaymentStep,
    origin: string,
    confirmedMicros: number | null,
    required: X402PaymentRequired,
    pins: PayPins = { payTo: [], allowancePayTo: [] },
    allowance = false,
): string | null {
    const link = payLinkRefusal(step, origin);
    if (link !== null) return link;
    const offer = required.accepts[0] as
        { extra?: { memo?: unknown }; payTo?: unknown } | undefined;
    if (offer?.extra?.memo !== step.orderId) return "memo";
    const pinned = allowance ? pins.allowancePayTo : [...pins.payTo, ...pins.allowancePayTo];
    if (pinned.length > 0 && !(typeof offer.payTo === "string" && pinned.includes(offer.payTo))) {
        return "pay_to";
    }
    if (confirmedMicros === null || step.amountMicros > confirmedMicros) return "price";
    const first = required.accepts[0] as { network?: unknown; asset?: unknown } | undefined;
    if (first?.network !== solanaMainnet || first.asset !== usdcMint) return "network";
    return null;
}

function asObject(v: unknown): Record<string, unknown> | null {
    return typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

// Pay's curl text is the body, the status line and headers then the body, or a status and body pair
export function parsePayBody(text: string): Record<string, unknown> | null {
    let found = asObject(parseJson(text));
    if (!found) {
        const line = text
            .split("\n")
            .reverse()
            .find((l) => l.startsWith("{"));
        found = line === undefined ? null : asObject(parseJson(line));
    }
    if (!found) return null;
    const body = typeof found.body === "string" ? parseJson(found.body) : found.body;
    return asObject(body) ?? found;
}

export type PayOutcome =
    | { kind: "paid" }
    | { kind: "declined"; reason: string }
    | { kind: "unavailable"; reason: string }
    // by names the payer, since only pay asks for Touch ID
    | { kind: "unknown"; by?: "pay" | "key" };

export interface PayOptions {
    // Ends pay's wait early, so an order with a short life still has time for its pay link
    timeoutMs?: number;
}

// An x402 order lives 5 minutes unless the step says otherwise
export const allowanceLifeMs = 5 * 60_000;
// Room left for the pay link after pay gave up, and the least time Touch ID needs
export const linkRoomMs = 2 * 60_000;
export const minPayWaitMs = 60_000;

export interface OrderPayer {
    // True when paying this step waits for a person, as Touch ID does, absent counts as true
    asksPerson?(step: PaymentStep): boolean;
    pay(
        step: PaymentStep,
        maxMicros: number,
        onProgress: () => void,
        opts?: PayOptions,
    ): Promise<PayOutcome>;
}

export interface PayCliOptions {
    command: string;
    origin: string;
    env: NodeJS.ProcessEnv;
    // The variable named by wallet_env, kept out of pay's environment
    walletEnv?: string | null;
    // The clock pay's one wait is measured on, replaced in tests
    now?: () => number;
    log: Log;
    timeoutMs?: number;
    progressMs?: number;
}

// One pay process per payment, so --max-payment is that order's confirmed price
export class PayCli implements OrderPayer {
    private readonly opts: PayCliOptions;

    constructor(opts: PayCliOptions) {
        this.opts = opts;
    }

    asksPerson(): boolean {
        return true;
    }

    async pay(
        step: PaymentStep,
        maxMicros: number,
        onProgress: () => void,
        opts: PayOptions = {},
    ): Promise<PayOutcome> {
        const { log } = this.opts;
        const now = this.opts.now ?? Date.now;
        log.info("pay started", { orderId: step.orderId });
        // One end for every attempt, start-up included, so the retry never adds a second wait
        const end = now() + (opts.timeoutMs ?? this.opts.timeoutMs ?? payTimeoutMs);
        const args = payArgs(this.opts.origin, maxMicros);
        let answer = await this.attempt(step, args, onProgress, end);
        if (answer.text !== null && networkBug.test(answer.text)) {
            if (end - now() < minPayWaitMs) {
                log.info("pay not retried, too little time", { orderId: step.orderId });
            } else {
                log.info("pay retried without its limits", { orderId: step.orderId });
                answer = await this.attempt(step, ["mcp"], onProgress, end);
            }
        }
        const outcome = answer.outcome;
        log.info("pay finished", {
            orderId: step.orderId,
            outcome: outcome.kind,
            ...(outcome.kind === "unavailable" ? { reason: outcome.reason } : {}),
        });
        return outcome.kind === "unknown" ? { kind: "unknown", by: "pay" } : outcome;
    }

    // One pay process, its outcome, and its curl text when it answered
    private async attempt(
        step: PaymentStep,
        args: string[],
        onProgress: () => void,
        end: number,
    ): Promise<{ outcome: PayOutcome; text: string | null }> {
        const left = () => end - (this.opts.now ?? Date.now)();
        const transport = new StdioClientTransport({
            command: this.opts.command,
            args,
            env: payEnv(this.opts.env, this.opts.walletEnv),
            stderr: "pipe",
        });
        // Pay's own words are never logged, they can name the payment
        (transport.stderr as NodeJS.ReadableStream | null)?.resume();
        // No capabilities and no handlers, so pay sees no elicitation and fails closed
        const client = new Client(
            { name: "bugnet-bridge", version: pkg.version },
            { capabilities: {} },
        );
        let ticker: NodeJS.Timeout | undefined;
        try {
            const tool = await this.start(client, transport, left);
            if (typeof tool !== "string") return { outcome: tool, text: null };
            // pay was never asked to pay, so nothing can have moved
            if (left() <= 0)
                return { outcome: { kind: "unavailable", reason: "start" }, text: null };
            ticker = setInterval(onProgress, this.opts.progressMs ?? progressEveryMs);
            try {
                const res = await client.callTool(
                    { name: tool, arguments: { url: step.payUrl } },
                    { timeout: left() },
                );
                const text = (res.content as { type: string; text?: string }[])
                    .map((c) => (c.type === "text" ? (c.text ?? "") : ""))
                    .join("\n");
                return { outcome: readAnswer(step, parsePayBody(text)), text };
            } catch {
                return { outcome: { kind: "unknown" }, text: null };
            }
        } finally {
            clearInterval(ticker);
            await client.close().catch(() => {});
        }
    }

    // The name of pay's curl tool, or why pay cannot be used
    private async start(
        client: Client,
        transport: StdioClientTransport,
        left: () => number,
    ): Promise<string | PayOutcome> {
        const bound = () => Math.max(1, Math.min(payStartTimeoutMs, left()));
        try {
            await client.connect(transport, { timeout: bound() });
            const { tools } = await client.listTools(undefined, { timeout: bound() });
            const tool =
                tools.find((t) => t.name === "curl") ?? tools.find((t) => t.name === "pay.curl");
            if (!tool) return { kind: "unavailable", reason: "no_curl" };
            const props = tool.inputSchema.properties as Record<string, unknown> | undefined;
            if (!props || !("url" in props)) return { kind: "unavailable", reason: "no_curl" };
            return tool.name;
        } catch {
            return { kind: "unavailable", reason: "start" };
        }
    }
}

// Port 8, a 200 says the order is paid and every non-2xx names a refusal
function readAnswer(step: PaymentStep, body: Record<string, unknown> | null): PayOutcome {
    if (body?.paid === true && body.orderId === step.orderId) return { kind: "paid" };
    if (typeof body?.refused === "string") {
        return { kind: "declined", reason: body.refused.slice(0, 64) };
    }
    return { kind: "unknown" };
}
