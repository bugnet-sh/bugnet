// Opt-in autopay pays a sandbox's start, extensions and allowances with the key, within its caps
import {
    isInputRequiredResult,
    type CallToolResult,
    type InputRequiredResult,
} from "@modelcontextprotocol/server";
import type { BridgePay } from "./bridge.ts";
import { dailyCeilingUsd, paymentCeilingUsd, taskHoursCeiling } from "./config.ts";
import { freesReservation } from "./keypay.ts";
import { waitPaid } from "./linkpay.ts";
import { handleTag, type Log } from "./log.ts";
import { notPaidLine, type NotPaid } from "./notpaid.ts";
import {
    afterPaymentText,
    notSpent,
    orderKey,
    readUnsure,
    recordPay,
    spentOrderText,
    spentOutcome,
    spentRefusals,
    unpaidText,
} from "./orders.ts";
import {
    payRefusal,
    paymentStep,
    priceMicros,
    progressEveryMs,
    usdText,
    type PaidTool,
    type PaymentStep,
    type PayOutcome,
} from "./pay.ts";
import { paymentRequired } from "./payment.ts";
import type { RemoteResult, RemoteTools } from "./remote.ts";
import type { SpendLedger } from "./spend.ts";
import { handleTask, isHandle, orderTask, type TaskLedger, type TaskTotals } from "./tasks.ts";

// Ahead of the gateway's own reminder under 3 minutes, so the agent is not nudged to pay too
export const extendLeadMs = 4 * 60_000;
export const idleMs = 20 * 60_000;
export const retryMs = 30_000;
// A deadline this far past the one checked means someone else already extended it
const movedMs = 60_000;
const statusTimeoutMs = 30_000;
const paidTimeTimeoutMs = 10_000;
const extendTimeoutMs = 150_000;
const settlingWaitMs = 60_000;

export const settingsPath = "~/.config/bugnet/mcp.toml";

export interface AutopaySettings {
    taskMicros: number;
    taskMinutes: number;
    maxPaymentMicros: number;
    dailyMicros: number;
}

export interface Timers {
    set(fn: () => void, ms: number): unknown;
    clear(timer: unknown): void;
}

const realTimers: Timers = {
    set(fn, ms) {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
    },
    clear(t) {
        clearTimeout(t as NodeJS.Timeout);
    },
};

export interface AutopayDeps {
    settings: AutopaySettings;
    tasks: TaskLedger;
    spend: Pick<SpendLedger, "spentToday">;
    remote: RemoteTools;
    pay: BridgePay;
    log: Log;
    now: () => number;
    timers?: Timers;
    // The signal that ends one gateway call after ms, replaced in tests to see the waits
    callSignal?: (name: string, ms: number) => AbortSignal;
}

export type CapName = "task_usd" | "task_hours" | "max_payment_usd" | "daily_usd";

export interface CapHit {
    cap: CapName;
    ask: TaskTotals;
    task: TaskTotals;
    // Today's payments from the wallet, for daily_usd
    today?: number;
}

export type Gate =
    { kind: "ok" } | { kind: "cap"; lines: string[] } | { kind: "refused"; reason: string };

type Reserved = { kind: "ok" } | { kind: "cap"; hit: CapHit } | { kind: "refused"; reason: string };

// Who paid an order applied to a sandbox, by its ledger entry, and the untie a failed count needs
type Count = { by: "autopay" | "hand"; untie?: { why: Untie; stop: Stop } };

// Whole dollars print as a setting reads, such as $5
export function dollars(micros: number): string {
    return micros % 1_000_000 === 0 ? `$${micros / 1_000_000}` : usdText(micros);
}

function hours(minutes: number): string {
    return `${Number((minutes / 60).toFixed(2))} h`;
}

const ceilings: Record<CapName, number> = {
    task_usd: dailyCeilingUsd,
    task_hours: taskHoursCeiling,
    max_payment_usd: paymentCeilingUsd,
    daily_usd: dailyCeilingUsd,
};

// Paid time comes in 10-minute blocks, and a package id's own number may name something else
const block = 10;

// The paid minutes an order buys, the most the gateway or the call names, or null when unreadable
export function orderMinutes(
    tool: string,
    args: Record<string, unknown>,
    result: CallToolResult,
    listed?: number,
): number | null {
    if (tool === "bugnet_x402_budget") return 0;
    const echoed = (result.structuredContent as { minutes?: unknown } | undefined)?.minutes;
    const known = [block];
    if (typeof echoed === "number" && Number.isSafeInteger(echoed) && echoed > 0) {
        known.push(echoed);
    }
    if (tool === "bugnet_extend" && listed !== undefined) known.push(listed);
    if (tool === "bugnet_start" && args.minutes !== undefined) {
        const asked = args.minutes;
        if (typeof asked !== "number" || !Number.isSafeInteger(asked) || asked <= 0) return null;
        known.push(Math.ceil(asked / block) * block);
    }
    return Math.max(...known);
}

// Only refusals that come before anything is signed, or before Payments broadcasts, moved nothing
function movedNothing(o: PayOutcome): boolean {
    if (o.kind !== "declined" && o.kind !== "unavailable") return false;
    if (freesReservation(o)) return true;
    if (o.kind === "unavailable" && (o.reason === "start" || o.reason === "no_curl")) return true;
    return o.reason.startsWith("key_") && o.reason !== "key_busy";
}

// Read afresh each time, since a check ends and clears it while a caller waits
const running = (t: { checking: Promise<void> | null }): Promise<void> | null => t.checking;

type Untie = "autopay_ledger" | "autopay_terms";

// The tools whose results name an order the gateway applied
const counted: ReadonlySet<string> = new Set([
    "bugnet_start",
    "bugnet_extend",
    "bugnet_x402_budget",
    "bugnet_redeem",
]);

// The key's refusals of the order itself, which no later try of the same terms passes
const lasting: ReadonlySet<string> = new Set([
    "key_pay_to",
    "key_network",
    "key_price",
    "key_amount",
]);

// The key signer's own refusals for the two caps it holds
function signerCap(o: PayOutcome): CapName | null {
    if (o.kind !== "unavailable") return null;
    if (o.reason === "key_payment_cap") return "max_payment_usd";
    return o.reason === "key_daily_cap" ? "daily_usd" : null;
}

function firstLine(r: CallToolResult): string {
    const text = r.content.find((c) => c.type === "text")?.text ?? "";
    return text.split("\n")[0]!.slice(0, 200);
}

interface Extension {
    packageId: string;
    minutes: number;
    priceUsd: string;
    available: boolean;
    reason?: string;
}

function isExtension(v: unknown): v is Extension {
    const e = v as Extension;
    return (
        typeof e === "object" &&
        e !== null &&
        typeof e.packageId === "string" &&
        Number.isSafeInteger(e.minutes) &&
        e.minutes > 0 &&
        e.minutes <= 1440 &&
        typeof e.priceUsd === "string" &&
        typeof e.available === "boolean"
    );
}

// The -more package status lists for the sandbox, or why there is none
function pickExtension(list: unknown, packageId: unknown): Extension | "lifetime" | null {
    const more = (Array.isArray(list) ? list : [])
        .filter(isExtension)
        .filter((e) => e.packageId.endsWith("-more"));
    const open = more.filter((e) => e.available);
    const own = open.find((e) => e.packageId === `${String(packageId)}-more`);
    if (own) return own;
    if (open.length === 1) return open[0]!;
    if (open.length === 0 && more.some((e) => e.reason === "exceeds_lifetime")) return "lifetime";
    return null;
}

interface StatusView {
    state?: unknown;
    packageId?: unknown;
    deadline?: unknown;
    usedSeconds?: unknown;
    extensions?: unknown;
}

// The sandbox's paid time as the gateway sees it, used and left, in whole minutes
function paidMinutes(s: StatusView, deadline: number, now: number): number {
    const used = typeof s.usedSeconds === "number" && s.usedSeconds >= 0 ? s.usedSeconds : 0;
    return Math.ceil((used + Math.max(0, deadline - now) / 1000) / 60);
}

type Stop =
    | { code: "stop" }
    | { code: "not_running"; state: string }
    | { code: "cap"; hit: CapHit }
    | { code: "lifetime"; step?: PaymentStep }
    | { code: "payment"; why: NotPaid }
    | { code: "unconfirmed"; step: PaymentStep; detail: string; byHand: boolean }
    | { code: "unsure"; step: PaymentStep }
    | { code: "review"; step: PaymentStep }
    | { code: "gone"; text: string }
    | { code: "ended"; step: PaymentStep; byHand: boolean }
    | { code: "refunded"; step: PaymentStep; detail: string; byHand: boolean }
    | { code: "terms" }
    | { code: "uncounted"; what: string | null };

// Ends auto-extend for this deadline only, never for good
type Park =
    | { why: "idle" | "gateway" | "no_offer" | "busy" | "ledger" | "late" }
    | { why: "refused"; detail: string }
    | { why: "unpaid"; line: string }
    | { why: "held"; orderId: string };

// States a sandbox never comes back from
const ended: ReadonlySet<unknown> = new Set(["ended", "failed", "stopping"]);
// Paying and applying an extension needs this much time before the deadline
export const minLeftMs = 90_000;

interface Tracked {
    deadline: number | null;
    lastUsed: number;
    timer: unknown;
    busy: boolean;
    // The check under way, which an agent's extension waits for
    checking: Promise<void> | null;
    // The agent's own extensions under way, which a check never pays beside
    agentExtends: number;
    // Stopped for good, so no later deadline brings auto-extend back
    stopped: boolean;
    // Why the check at this deadline did not extend, until a later deadline or a use
    parked: Park["why"] | null;
}

export class Autopay {
    private readonly deps: AutopayDeps;
    private readonly timers: Timers;
    private readonly tracked = new Map<string, Tracked>();
    private readonly deadlines = new Map<string, number>();
    private readonly notes = new Map<string, string[]>();
    private readonly capped = new Map<string, readonly string[]>();
    private readonly running = new Set<Promise<void>>();
    // Sandboxes this bridge started under autopay, whose extensions and allowances it may pay
    private readonly owned = new Set<string>();
    // Sandboxes whose start could not join their task, which autopay never pays for again
    private readonly untiedHandles = new Map<string, Untie>();
    // The stop each untie said, to say again with an end a payment under way then moved
    private readonly untieStops = new Map<string, Stop>();

    constructor(deps: AutopayDeps) {
        this.deps = deps;
        this.timers = deps.timers ?? realTimers;
    }

    /* The calls the bridge relays */

    // Any call naming the handle counts as use
    touch(handle: unknown): void {
        if (!isHandle(handle)) return;
        const t = this.tracked.get(handle);
        if (!t) return;
        t.lastUsed = this.deps.now();
        if (t.parked === "idle" && !t.busy && !t.stopped && (t.deadline ?? 0) > this.deps.now()) {
            t.parked = null;
            this.schedule(handle, t, this.deps.now());
        }
    }

    // The agent asked to stop the sandbox, which counts once the call is sent and never as use
    stopping(handle: unknown): void {
        if (!isHandle(handle)) return;
        const t = this.tracked.get(handle);
        if (t && !t.stopped) this.stop(handle, t, { code: "stop" });
    }

    observe(tool: string, args: Record<string, unknown>, result: RemoteResult): void {
        if (isInputRequiredResult(result)) return;
        const r = result as CallToolResult;
        const sc = r.structuredContent as { handle?: unknown; deadline?: unknown } | undefined;
        // A started sandbox is the one the result names, never a handle the agent passed
        const handle = isHandle(sc?.handle)
            ? sc.handle
            : isHandle(args.handle)
              ? args.handle
              : null;
        if (handle === null) return;
        if (tool === "bugnet_stop") return this.stopping(handle);
        const deadline = typeof sc?.deadline === "string" ? Date.parse(sc.deadline) : NaN;
        if (r.isError || !Number.isFinite(deadline)) return;
        this.deadlines.set(handle, deadline);
        const t = this.tracked.get(handle);
        if (!t || t.stopped) return;
        const moved = t.deadline !== deadline;
        t.deadline = deadline;
        if (t.busy) return;
        if (moved) t.parked = null;
        if (moved || (t.timer === undefined && t.parked === null)) {
            this.schedule(handle, t, deadline - extendLeadMs);
        }
    }

    // A restart or another bridge never resets the budget, and a failed tie fails closed
    async tieStart(tool: string, result: RemoteResult): Promise<void> {
        if (tool !== "bugnet_start" && tool !== "bugnet_redeem") return;
        if (isInputRequiredResult(result) || (result as CallToolResult).isError) return;
        const sc = (result as CallToolResult).structuredContent as
            { orderId?: unknown; handle?: unknown } | undefined;
        if (typeof sc?.orderId !== "string" || !isHandle(sc.handle)) return;
        const handle = sc.handle;
        try {
            await this.deps.tasks.tie(sc.orderId, handle);
        } catch {
            await this.untie(handle, "autopay_ledger");
        }
    }

    // Every payment for a sandbox counts in task_usd, a start or extension paid by hand included
    async countPaid(
        tool: string,
        args: Record<string, unknown>,
        result: RemoteResult,
        adopted: string | null,
    ): Promise<void> {
        if (!counted.has(tool)) return;
        if (isInputRequiredResult(result) || (result as CallToolResult).isError) return;
        const sc = (result as CallToolResult).structuredContent as
            { orderId?: unknown; handle?: unknown } | undefined;
        // Only the gateway names the order it applied, never an argument the agent passed
        const orderId = typeof sc?.orderId === "string" ? sc.orderId : null;
        // A redeemed start names its new sandbox, so the agent's handle is read only when none is
        const named = isHandle(sc?.handle) ? sc.handle : isHandle(args.handle) ? args.handle : null;
        const handle = adopted ?? (named !== null && this.owned.has(named) ? named : null);
        if (orderId === null || handle === null) return;
        const c = await this.countOrder(handle, orderId);
        if (c.untie) await this.untie(handle, c.untie.why, c.untie.stop);
    }

    // Counts an order applied to an owned sandbox, saying who paid it and any untie it needs
    private async countOrder(handle: string, orderId: string, known?: TaskTotals): Promise<Count> {
        const task = handleTask(handle);
        let lacked = false;
        let terms: TaskTotals | undefined;
        try {
            const has = await this.deps.tasks.has(task, orderId);
            if (has === true) return { by: "autopay" };
            // An unreadable entry may be autopay's own, so only a missing one was paid by hand
            lacked = has === false;
            const noted = this.deps.pay.orders.terms(orderId);
            terms =
                known ??
                (noted && noted.minutes !== null
                    ? { micros: noted.micros, minutes: noted.minutes }
                    : undefined);
            if (terms === undefined) {
                const stop: Stop = { code: "terms" };
                return { by: lacked ? "hand" : "autopay", untie: { why: "autopay_terms", stop } };
            }
            if (!(await this.deps.tasks.record(task, orderId, terms))) return { by: "autopay" };
            this.deps.log.info("autopay counted a payment it did not make", {
                handle: handleTag(handle),
                orderId,
                micros: terms.micros,
            });
            return { by: "hand" };
        } catch {
            // Named only when the user paid it, an order of no minutes being an x402 allowance
            const what =
                !lacked || terms === undefined
                    ? null
                    : terms.minutes === 0
                      ? "the x402 allowance"
                      : "the extension";
            const stop: Stop = { code: "uncounted", what };
            return { by: lacked ? "hand" : "autopay", untie: { why: "autopay_ledger", stop } };
        }
    }

    // A sandbox whose spend cannot be told is never tracked or autopaid again
    private async untie(handle: string, why: Untie, said?: Stop): Promise<void> {
        this.untiedHandles.set(handle, why);
        this.deps.log.warn("autopay task not tied", { handle: handleTag(handle), reason: why });
        await this.deps.tasks.markUntied(handle).catch(() => {
            this.deps.log.warn("autopay untied mark not kept", { handle: handleTag(handle) });
        });
        const outcome = { kind: "unavailable" as const, reason: why };
        const stop: Stop =
            said ??
            (why === "autopay_terms"
                ? { code: "terms" }
                : { code: "payment", why: { kind: "outcome", outcome } });
        this.untieStops.set(handle, stop);
        const t = this.tracked.get(handle);
        if (t) this.stop(handle, t, stop);
    }

    // A sandbox this bridge started, which auto-extend watches unless its start was not tied
    async started(handle: string, result: RemoteResult): Promise<void> {
        if (isInputRequiredResult(result)) return;
        this.owned.add(handle);
        const sc = (result as CallToolResult).structuredContent as
            { deadline?: unknown } | undefined;
        if (this.untiedHandles.has(handle) || this.tracked.has(handle)) return;
        const deadline = typeof sc?.deadline === "string" ? Date.parse(sc.deadline) : NaN;
        const t: Tracked = {
            deadline: Number.isFinite(deadline) ? deadline : null,
            lastUsed: this.deps.now(),
            timer: undefined,
            busy: false,
            checking: null,
            agentExtends: 0,
            stopped: false,
            parked: null,
        };
        this.tracked.set(handle, t);
        if (t.deadline !== null) {
            this.deadlines.set(handle, t.deadline);
            this.schedule(handle, t, t.deadline - extendLeadMs);
        }
    }

    // The lines waiting for the next result that names the handle, given once
    takeNotes(handle: unknown): string[] {
        if (!isHandle(handle)) return [];
        const lines = this.notes.get(handle) ?? [];
        this.notes.delete(handle);
        return lines;
    }

    /* Payments for the agent's own paid calls */

    // Checks the task's dollars and hours, then the per-payment and daily caps, and holds the order
    async gate(
        tool: PaidTool,
        args: Record<string, unknown>,
        result: CallToolResult,
        step: PaymentStep,
    ): Promise<Gate> {
        const handle = tool === "bugnet_start" ? null : isHandle(args.handle) ? args.handle : null;
        if (tool !== "bugnet_start" && handle === null) {
            return { kind: "refused", reason: "autopay_task" };
        }
        // An injected handle or order would otherwise spend the user's money with no click
        const own =
            handle === null ? this.deps.pay.orders.isOwn(step.orderId) : this.owned.has(handle);
        if (!own) return { kind: "refused", reason: "autopay_not_owned" };
        const untied = handle === null ? null : await this.isUntied(handle);
        if (untied !== null) return { kind: "refused", reason: untied };
        // Time paid by hand never reached the ledger, so the sandbox's own paid time counts too
        let floor = 0;
        let listed: number | undefined;
        if (tool === "bugnet_extend" && handle !== null) {
            const paid = await this.paidTime(handle);
            if (paid === null) return { kind: "refused", reason: "autopay_status" };
            floor = paid.minutes;
            listed = paid.list.find((e) => e.packageId === args.packageId)?.minutes;
        }
        const minutes = orderMinutes(tool, args, result, listed);
        if (minutes === null) return { kind: "refused", reason: "autopay_minutes" };
        const task = handle === null ? orderTask(step.orderId) : handleTask(handle);
        const ask = { micros: step.amountMicros, minutes };
        const r = await this.reserve(task, step.orderId, ask, floor);
        if (r.kind !== "cap") return r;
        return { kind: "cap", lines: await this.capLines(r.hit, step, handle) };
    }

    // A payment that surely moved nothing gives its dollars and minutes back to the task
    async settle(orderId: string, outcome: PayOutcome): Promise<void> {
        await this.deps.tasks.settle(orderId, !movedNothing(outcome)).catch(() => {
            this.deps.log.warn("autopay task settle failed", { orderId });
        });
    }

    // The plain answer when the key signer itself refused for its per-payment or daily cap
    async outcomeCap(
        tool: PaidTool,
        args: Record<string, unknown>,
        step: PaymentStep,
        outcome: PayOutcome,
    ): Promise<string[] | null> {
        const cap = signerCap(outcome);
        if (cap === null) return null;
        const handle = tool === "bugnet_start" ? null : isHandle(args.handle) ? args.handle : null;
        const task = handle === null ? orderTask(step.orderId) : handleTask(handle);
        const totals = await this.deps.tasks.totals(task).catch(() => ({ micros: 0, minutes: 0 }));
        const today =
            cap === "daily_usd"
                ? await this.deps.spend.spentToday().catch(() => undefined)
                : undefined;
        const hit: CapHit = {
            cap,
            ask: { micros: step.amountMicros, minutes: 0 },
            task: totals,
            ...(today !== undefined ? { today } : {}),
        };
        return this.capLines(hit, step, handle);
    }

    private async isUntied(handle: string): Promise<Untie | null> {
        const known = this.untiedHandles.get(handle);
        if (known !== undefined) return known;
        const marked = await this.deps.tasks.untied(handle).catch(() => true);
        return marked ? "autopay_ledger" : null;
    }

    rememberCap(orderId: string, lines: readonly string[]): void {
        this.capped.set(orderId, lines);
    }

    cappedLines(orderId: string): readonly string[] | undefined {
        return this.capped.get(orderId);
    }

    private async capHit(
        task: string,
        ask: TaskTotals,
        floorMinutes = 0,
    ): Promise<{ hit: CapHit | null; totals: TaskTotals }> {
        const s = this.deps.settings;
        const t = await this.deps.tasks.totals(task);
        const totals = { micros: t.micros, minutes: Math.max(t.minutes, floorMinutes) };
        const hit = (cap: CapName, today?: number): CapHit => ({
            cap,
            ask,
            task: totals,
            ...(today !== undefined ? { today } : {}),
        });
        if (totals.micros + ask.micros > s.taskMicros) return { hit: hit("task_usd"), totals: t };
        if (totals.minutes + ask.minutes > s.taskMinutes) {
            return { hit: hit("task_hours"), totals: t };
        }
        if (ask.micros > s.maxPaymentMicros) return { hit: hit("max_payment_usd"), totals: t };
        const today = await this.deps.spend.spentToday();
        if (today + ask.micros > s.dailyMicros) return { hit: hit("daily_usd", today), totals: t };
        return { hit: null, totals: t };
    }

    // Every cap first, then a claim on the task that holds against other bridge processes too
    private async reserve(
        task: string,
        orderId: string,
        ask: TaskTotals,
        floorMinutes = 0,
    ): Promise<Reserved> {
        const s = this.deps.settings;
        try {
            const { hit, totals } = await this.capHit(task, ask, floorMinutes);
            if (hit) return { kind: "cap", hit };
            const extra = Math.max(0, floorMinutes - totals.minutes);
            const c = await this.deps.tasks.claim(task, orderId, ask, {
                micros: s.taskMicros,
                minutes: s.taskMinutes - extra,
            });
            if (c.kind === "reserved") return { kind: "ok" };
            if (c.kind === "already_reserved") {
                return { kind: "refused", reason: "key_already_reserved" };
            }
            return { kind: "cap", hit: { cap: c.cap, ask, task: c.spent } };
        } catch {
            return { kind: "refused", reason: "autopay_ledger" };
        }
    }

    private limit(cap: CapName): string {
        const s = this.deps.settings;
        switch (cap) {
            case "task_usd":
                return dollars(s.taskMicros);
            case "task_hours":
                return hours(s.taskMinutes);
            case "max_payment_usd":
                return dollars(s.maxPaymentMicros);
            case "daily_usd":
                return dollars(s.dailyMicros);
        }
    }

    private spentText(hit: CapHit): string {
        if (hit.cap === "daily_usd" && hit.today !== undefined) {
            return `Payments from this computer's wallet total ${usdText(hit.today)} today (UTC)`;
        }
        return (
            `This task has spent ${usdText(hit.task.micros)} for ` +
            `${hit.task.minutes} paid min so far`
        );
    }

    // A restart forgets which sandboxes the bridge started, so a raised cap reaches only new ones
    private raiseText(cap: CapName): string {
        return (
            (cap === "daily_usd" ? "daily_usd counts again from 0 at the next UTC day. " : "") +
            `A raised ${cap} in ${settingsPath} (at most ${ceilings[cap]}) applies to sandboxes ` +
            "started after the bridge restarts."
        );
    }

    private async capLines(hit: CapHit, step: PaymentStep, handle: string | null) {
        const ask = hit.ask;
        const asks =
            `the order asks ${usdText(ask.micros)}` +
            (ask.minutes > 0 ? ` for ${ask.minutes} min` : "");
        const deadline = handle === null ? undefined : await this.deadlineOf(handle);
        return [
            `Autopay did not pay order ${step.orderId}: it would pass ${hit.cap} ` +
                `(${this.limit(hit.cap)}).`,
            `${this.spentText(hit)}, and ${asks}.`,
            ...(deadline !== undefined
                ? [`This sandbox ends at ${new Date(deadline).toISOString()}.`]
                : []),
            this.raiseText(hit.cap),
            "The user may still pay this one order by hand at its link.",
        ];
    }

    // Used and left, from one free status call, or null when it cannot be read
    private async paidTime(handle: string): Promise<{ minutes: number; list: Extension[] } | null> {
        const r = await this.call("bugnet_status", { handle }, paidTimeTimeoutMs).catch(() => null);
        const s = r?.isError ? undefined : (r?.structuredContent as StatusView | undefined);
        const deadline = typeof s?.deadline === "string" ? Date.parse(s.deadline) : NaN;
        if (!s || !Number.isFinite(deadline)) return null;
        this.deadlines.set(handle, deadline);
        const list = (Array.isArray(s.extensions) ? s.extensions : []).filter(isExtension);
        return { minutes: paidMinutes(s, deadline, this.deps.now()), list };
    }

    // The sandbox's deadline as last seen, or as a free status call reads it now
    private async deadlineOf(handle: string): Promise<number | undefined> {
        const seen = this.deadlines.get(handle);
        if (seen !== undefined) return seen;
        const r = await this.call("bugnet_status", { handle }, 10_000).catch(() => null);
        const d = (r?.structuredContent as { deadline?: unknown } | undefined)?.deadline;
        const at = typeof d === "string" ? Date.parse(d) : NaN;
        return Number.isFinite(at) ? at : undefined;
    }

    /* Auto-extend */

    // Resolves once no check is running, for tests and shutdown
    async idle(): Promise<void> {
        while (this.running.size > 0) await Promise.all([...this.running]);
    }

    close(): void {
        for (const t of this.tracked.values()) this.clearTimer(t);
    }

    private clearTimer(t: Tracked): void {
        if (t.timer !== undefined) this.timers.clear(t.timer);
        t.timer = undefined;
    }

    private schedule(handle: string, t: Tracked, at: number): void {
        this.clearTimer(t);
        if (t.stopped) return;
        t.timer = this.timers.set(
            () => {
                t.timer = undefined;
                const run = this.check(handle).finally(() => this.running.delete(run));
                this.running.add(run);
            },
            Math.max(0, at - this.deps.now()),
        );
    }

    private note(handle: string, line: string): void {
        this.notes.set(handle, [...(this.notes.get(handle) ?? []), line]);
    }

    private endsAt(t: Tracked): string {
        return t.deadline === null ? "" : ` It ends at ${new Date(t.deadline).toISOString()}.`;
    }

    private stop(handle: string, t: Tracked, why: Stop): void {
        // A check that outlived the stop has nothing more to say
        if (t.stopped) return;
        t.stopped = true;
        this.clearTimer(t);
        const cap = why.code === "cap" ? { cap: why.hit.cap } : {};
        this.deps.log.warn("autopay stopped", {
            handle: handleTag(handle),
            reason: why.code,
            ...cap,
        });
        this.note(handle, this.stopLine(t, why));
    }

    private stopLine(t: Tracked, why: Stop): string {
        const head = "Autopay stopped extending this sandbox";
        let line: string;
        switch (why.code) {
            case "stop":
                line = `${head}: bugnet_stop was called.`;
                break;
            case "not_running":
                line = `${head}: it is no longer running (${why.state}).`;
                break;
            case "cap": {
                const { hit } = why;
                line =
                    `${head}: the next ${hit.ask.minutes} min for ${usdText(hit.ask.micros)} ` +
                    `would pass ${hit.cap} (${this.limit(hit.cap)}). ${this.spentText(hit)}.` +
                    this.endsAt(t) +
                    " To add time now, call bugnet_extend and the user pays that extension by " +
                    "hand " +
                    `at its link. ${this.raiseText(hit.cap)}`;
                break;
            }
            case "lifetime":
                line =
                    `${head}: it has reached the longest time a sandbox can run.` +
                    this.endsAt(t) +
                    " Download what you need before then." +
                    (why.step ? spentOrderText(why.step) : "");
                break;
            case "payment":
                line = `${head}. ${notPaidLine(why.why)}${this.endsAt(t)}`;
                break;
            case "unsure":
                line =
                    `${head}: it cannot tell yet whether its payment for order ` +
                    `${why.step.orderId} landed, so it pays nothing more. The next bugnet_extend ` +
                    `for this sandbox uses that order if it did.${this.endsAt(t)}`;
                break;
            case "review":
                line =
                    `${head}: its payment for order ${why.step.orderId} is being checked by ` +
                    "hand, " +
                    `so it pays nothing more. Tell the user before paying again.${this.endsAt(t)}`;
                break;
            case "gone":
                line = `${head}: ${why.text}${this.endsAt(t)}`;
                break;
            case "ended":
                line = why.byHand
                    ? `${head}: the sandbox ended before the order the user paid at its link ` +
                      `(${why.step.orderId}) was applied.${spentOrderText(why.step)}`
                    : `${head}: it paid order ${why.step.orderId} for more time, but the sandbox ` +
                      `ended first.${spentOrderText(why.step)}`;
                break;
            case "uncounted":
                line =
                    why.what === null
                        ? `${head}: it could not read or write its task ledger in ` +
                          `~/.config/bugnet/tasks.${this.endsAt(t)}`
                        : `${head}: it could not record ${why.what} the user paid at its link in ` +
                          `its task ledger.${this.endsAt(t)}`;
                break;
            case "terms":
                line =
                    "Autopay could not tell what an order paid by hand cost, so it stopped " +
                    `paying for this sandbox.${this.endsAt(t)}`;
                break;
            case "refunded":
                line = why.byHand
                    ? `${head}: the order the user paid at its link (${why.step.orderId}) was ` +
                      `not applied (${why.detail}).${spentOrderText(why.step)}`
                    : `${head}: it paid order ${why.step.orderId} for more time, but Bugnet ` +
                      `did not apply it (${why.detail}).${spentOrderText(why.step)}`;
                break;
            case "unconfirmed":
                line = why.byHand
                    ? `${head}: the extension from the order the user paid at its link ` +
                      `(${why.step.orderId}) was not confirmed (${why.detail}).` +
                      afterPaymentText(why.step)
                    : `${head}: it paid order ${why.step.orderId} for more time, but the ` +
                      `extension was not confirmed (${why.detail}).${afterPaymentText(why.step)}`;
                break;
        }
        return line;
    }

    // Says the stop again once a payment under way at the untie moved the sandbox's end
    private restate(handle: string, t: Tracked): void {
        const stop = this.untieStops.get(handle);
        if (stop) this.note(handle, this.stopLine(t, stop));
    }

    // Leaves this deadline as it is, and a later deadline or a use starts auto-extend again
    private park(handle: string, t: Tracked, park: Park): void {
        if (t.stopped) return;
        t.parked = park.why;
        this.clearTimer(t);
        this.deps.log.info("autopay did not extend", {
            handle: handleTag(handle),
            reason: park.why,
        });
        const head = "Autopay did not extend this sandbox";
        const cause =
            park.why === "refused"
                ? `${head}: the extension was refused (${park.detail}).`
                : park.why === "unpaid"
                  ? `${head}. ${park.line}`
                  : park.why === "held"
                    ? `${head}: the payment for order ${park.orderId} may still land, so it ` +
                      "opens " +
                      "no second order. The next bugnet_extend for this sandbox uses that order " +
                      "if it did."
                    : {
                          idle: `${head}, since no call used it for ${idleMs / 60_000} minutes.`,
                          no_offer: `${head}: no extension was on offer.`,
                          busy: `${head}: an extension the agent asked for was still under way.`,
                          gateway: `${head}: Bugnet's gateway did not answer.`,
                          ledger:
                              `${head}: autopay could not read or write its task ledger in ` +
                              "~/.config/bugnet/tasks.",
                          late: `${head}: it is too close to the deadline.`,
                      }[park.why];
        // The held order's line already says what the next bugnet_extend does
        const next = park.why === "held" ? "" : " Call bugnet_extend to add time.";
        this.note(handle, `${cause}${this.endsAt(t)}${next}`);
    }

    // A one-off failure that charged nothing is tried again while there is time, then parks
    private retry(handle: string, t: Tracked, park: Park): void {
        if (t.stopped) return;
        if (t.deadline !== null && t.deadline - this.deps.now() > retryMs + movedMs) {
            this.deps.log.info("autopay retries", { handle: handleTag(handle), reason: park.why });
            this.schedule(handle, t, this.deps.now() + retryMs);
            return;
        }
        this.park(handle, t, park);
    }

    // The time left caps every call, and a deadline too close for a payment opens no order
    private left(t: Tracked): number {
        return t.deadline === null ? 0 : t.deadline - this.deps.now();
    }

    private callMs(t: Tracked, most: number): number {
        return Math.max(1_000, Math.min(most, this.left(t)));
    }

    private async call(
        name: string,
        args: Record<string, unknown>,
        ms: number,
    ): Promise<CallToolResult> {
        const signal = this.deps.callSignal?.(name, ms) ?? AbortSignal.timeout(ms);
        const r: RemoteResult = await this.deps.remote.callTool(
            { name, arguments: args },
            { signal },
        );
        if (isInputRequiredResult(r)) throw new Error("input required");
        return r as CallToolResult;
    }

    private check(handle: string): Promise<void> {
        const t = this.tracked.get(handle);
        if (!t || t.stopped || t.busy) return Promise.resolve();
        t.busy = true;
        const run = (async () => {
            try {
                await this.checkOnce(handle, t);
            } catch (e) {
                this.deps.log.warn("autopay check failed", {
                    handle: handleTag(handle),
                    err: e instanceof Error ? e.message.slice(0, 200) : "unknown",
                });
                if (!t.stopped && t.timer === undefined) this.park(handle, t, { why: "gateway" });
            } finally {
                t.busy = false;
                t.checking = null;
            }
        })();
        t.checking = run;
        return run;
    }

    // An agent's extension of a watched sandbox waits for a running check, then holds checks off
    async agentExtend(
        handle: unknown,
        waiting: () => void,
        signal: AbortSignal,
    ): Promise<() => void> {
        const t = isHandle(handle) ? this.tracked.get(handle) : undefined;
        if (!t) return () => {};
        if (t.checking) {
            const aborted = new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), { once: true });
            });
            waiting();
            // Progress keeps a client with a fixed tool timeout from giving up while it waits
            const ticker = setInterval(waiting, progressEveryMs);
            ticker.unref();
            try {
                for (let c = running(t); c !== null && !signal.aborted; c = running(t)) {
                    await Promise.race([c, aborted]);
                }
            } finally {
                clearInterval(ticker);
            }
            signal.throwIfAborted();
        }
        t.agentExtends += 1;
        let done = false;
        return () => {
            if (done) return;
            done = true;
            t.agentExtends -= 1;
        };
    }

    // Paying, paid, or maybe paid, any of these means no second order may open for the sandbox
    private async underWay(handle: string, t: Tracked, list: unknown): Promise<boolean> {
        if (t.agentExtends > 0) {
            this.retry(handle, t, { why: "busy" });
            return true;
        }
        const { orders, status } = this.deps.pay;
        const holds = orders.holdsWith(`extend\0${handle}\0`);
        if (holds.some((h) => h.state === "paying" || h.state === "paid")) {
            this.retry(handle, t, { why: "busy" });
            return true;
        }
        for (const h of holds) {
            if (h.state !== "unknown" || (!h.tried && !h.link)) continue;
            const signal = AbortSignal.timeout(statusTimeoutMs);
            const read = await readUnsure(orders, status, h.orderId, signal);
            if (read === "expired" || read === "unknown_order" || read === "refunded") continue;
            const ext = (Array.isArray(list) ? list : [])
                .filter(isExtension)
                .find((e) => e.packageId === h.key.split("\0")[2]);
            if (read === "paid" && ext) {
                orders.markPaid(h.orderId, "paid");
                const args = { handle, packageId: ext.packageId, confirmPriceUsd: ext.priceUsd };
                await this.redeem(handle, t, args, h, {
                    micros: h.amountMicros,
                    minutes: ext.minutes,
                });
                return true;
            }
            this.park(handle, t, { why: "held", orderId: h.orderId });
            return true;
        }
        return false;
    }

    // One look before the deadline, extending a sandbox that runs, was used and fits
    private async checkOnce(handle: string, t: Tracked): Promise<void> {
        const now = this.deps.now;
        // A status read now could answer from before the agent's extension lands
        if (t.agentExtends > 0) return this.retry(handle, t, { why: "busy" });
        const status = await this.call(
            "bugnet_status",
            { handle },
            this.callMs(t, statusTimeoutMs),
        ).catch(() => null);
        const s = status?.isError
            ? undefined
            : (status?.structuredContent as StatusView | undefined);
        if (!s) return this.retry(handle, t, { why: "gateway" });
        if (ended.has(s.state)) {
            return this.stop(handle, t, { code: "not_running", state: String(s.state) });
        }
        const read = typeof s.deadline === "string" ? Date.parse(s.deadline) : NaN;
        if (s.state !== "ready" || !Number.isFinite(read)) {
            return this.retry(handle, t, { why: "gateway" });
        }
        // A deadline a result already showed is never moved back by an older status answer
        const deadline = Math.max(read, t.deadline ?? read);
        t.deadline = deadline;
        this.deadlines.set(handle, deadline);
        if (deadline - now() > extendLeadMs + movedMs) {
            return this.schedule(handle, t, deadline - extendLeadMs);
        }
        if (t.stopped) return;
        if (now() - t.lastUsed >= idleMs) return this.park(handle, t, { why: "idle" });
        const ext = pickExtension(s.extensions, s.packageId);
        if (ext === "lifetime") return this.stop(handle, t, { code: "lifetime" });
        if (ext === null) return this.retry(handle, t, { why: "no_offer" });
        const price = priceMicros(ext.priceUsd);
        if (price === null || price <= 0) {
            return this.retry(handle, t, { why: "refused", detail: "the extension has no price" });
        }
        const task = handleTask(handle);
        const floor = paidMinutes(s, deadline, now());
        const ask = { micros: price, minutes: ext.minutes };
        let pre: CapHit | null;
        try {
            pre = (await this.capHit(task, ask, floor)).hit;
        } catch {
            return this.retry(handle, t, { why: "ledger" });
        }
        if (pre) return this.stop(handle, t, { code: "cap", hit: pre });
        if (await this.underWay(handle, t, s.extensions)) return;
        if (this.left(t) < minLeftMs) return this.park(handle, t, { why: "late" });
        const args = { handle, packageId: ext.packageId, confirmPriceUsd: ext.priceUsd };
        const first = await this.call("bugnet_extend", args, this.callMs(t, extendTimeoutMs)).catch(
            () => null,
        );
        if (!first) return this.retry(handle, t, { why: "gateway" });
        const step = paymentStep("bugnet_extend", first);
        if (!step) {
            if (!first.isError) return this.extended(handle, t, first, { micros: 0, minutes: 0 });
            const detail = firstLine(first);
            const reason = (first.structuredContent as { reason?: unknown } | undefined)?.reason;
            if (reason === "exceeds_lifetime" || /longest time a sandbox can run/.test(detail)) {
                return this.stop(handle, t, { code: "lifetime" });
            }
            return this.retry(handle, t, { why: "refused", detail });
        }
        await this.payAndRedeem(handle, t, args, first, step, { task, ask, floor, price });
    }

    private async payAndRedeem(
        handle: string,
        t: Tracked,
        args: { handle: string; packageId: string; confirmPriceUsd: string },
        first: CallToolResult,
        step: PaymentStep,
        o: { task: string; ask: TaskTotals; floor: number; price: number },
    ): Promise<void> {
        const pay = this.deps.pay;
        const pins = pay.pins ?? { payTo: [], allowancePayTo: [] };
        const check = payRefusal(step, pay.origin, o.price, paymentRequired(first)!, pins);
        if (check !== null) {
            const why: NotPaid = {
                kind: "check",
                check,
                askedMicros: step.amountMicros,
                confirmedMicros: o.price,
            };
            return this.stop(handle, t, { code: "payment", why });
        }
        const paidAsk = { micros: step.amountMicros, minutes: o.ask.minutes };
        const gate = await this.reserve(o.task, step.orderId, paidAsk, o.floor);
        if (gate.kind === "cap") return this.stop(handle, t, { code: "cap", hit: gate.hit });
        if (gate.kind === "refused") return this.retry(handle, t, { why: "ledger" });
        // A stop sent, or a deadline come close, while the order was held pays nothing
        if (t.stopped || this.left(t) < minLeftMs) {
            await this.deps.tasks.settle(step.orderId, false).catch(() => {});
            if (!t.stopped) this.park(handle, t, { why: "late" });
            return;
        }
        const { orders } = pay;
        orders.see(orderKey("bugnet_extend", args), step);
        // So a hand payment of this order at its link is counted at its own price
        orders.noteTerms(step.orderId, paidAsk);
        orders.markTried(step.orderId);
        const flight: Promise<PayOutcome> = pay.payer
            ? pay.payer
                  .pay(step, step.amountMicros, () => {})
                  .catch((): PayOutcome => ({ kind: "unknown" }))
            : Promise.resolve({ kind: "unavailable", reason: "key_none" });
        orders.markPaying(step.orderId, flight);
        const outcome = await flight;
        recordPay(orders, step.orderId, outcome);
        await this.settle(step.orderId, outcome);
        if (outcome.kind !== "paid") {
            if (!(await this.landed(handle, t, step, outcome, o.task, paidAsk))) return;
            orders.markPaid(step.orderId, "paid");
        }
        await this.redeem(handle, t, args, step, paidAsk);
    }

    // Applies a paid extension order, and says plainly what became of it when that fails
    private async redeem(
        handle: string,
        t: Tracked,
        args: { handle: string; packageId: string; confirmPriceUsd: string },
        step: PaymentStep,
        paidAsk: TaskTotals,
    ): Promise<void> {
        const { orders } = this.deps.pay;
        const redeemArgs = { ...args, orderId: step.orderId, claim: step.claim };
        const again = await this.call(
            "bugnet_extend",
            redeemArgs,
            this.callMs(t, extendTimeoutMs),
        ).catch(() => null);
        if (again && !again.isError) {
            orders.drop(step.orderId);
            // The new end is kept first, so a stop line from the count below names it
            const d = (again.structuredContent as { deadline?: unknown } | undefined)?.deadline;
            const end = typeof d === "string" ? Date.parse(d) : NaN;
            if (Number.isFinite(end)) {
                t.deadline = end;
                this.deadlines.set(handle, end);
            }
            // Untied before this count, by another call while this payment was under way
            const was = this.untiedHandles.has(handle);
            const c = await this.countOrder(handle, step.orderId, paidAsk);
            // A hand payment this count could not record is told by its stop line alone
            if (c.untie && c.by === "hand" && !was) {
                return this.untie(handle, c.untie.why, c.untie.stop);
            }
            const untied = was || c.untie !== undefined;
            await this.extended(handle, t, again, paidAsk, c.by === "hand", untied);
            if (c.untie) await this.untie(handle, c.untie.why, c.untie.stop);
            if (was) this.restate(handle, t);
            return;
        }
        // An order the task lacks was paid by hand, so its stop line never says autopay paid it
        const lacked = await this.deps.tasks
            .has(handleTask(handle), step.orderId)
            .catch(() => true);
        const byHand = lacked === false;
        // No answer in time may still have applied it, so the paid order stays held for the agent
        if (again === null) {
            const detail = "Bugnet's gateway did not answer in time";
            return this.stop(handle, t, { code: "unconfirmed", step, detail, byHand });
        }
        const sc = again.structuredContent as { refusal?: unknown; reason?: unknown } | undefined;
        const refusal = typeof sc?.refusal === "string" ? sc.refusal : null;
        const detail = firstLine(again);
        const spent = refusal !== null && spentRefusals.has(refusal) && !notSpent.has(refusal);
        if (sc?.reason === "exceeds_lifetime") {
            if (spent) orders.drop(step.orderId);
            return this.stop(handle, t, { code: "lifetime", ...(spent ? { step } : {}) });
        }
        const ended =
            refusal === "sandbox_ended" ||
            refusal === "sandbox_unknown" ||
            /has ended/.test(detail) ||
            (await this.endedNow(handle, t));
        if (ended) {
            orders.drop(step.orderId);
            return this.stop(handle, t, { code: "ended", step, byHand });
        }
        if (spent) {
            orders.drop(step.orderId);
            return this.stop(handle, t, { code: "refunded", step, detail, byHand });
        }
        return this.stop(handle, t, { code: "unconfirmed", step, detail, byHand });
    }

    // One free status read, true only when it says the sandbox is gone
    private async endedNow(handle: string, t: Tracked): Promise<boolean> {
        const r = await this.call(
            "bugnet_status",
            { handle },
            this.callMs(t, statusTimeoutMs),
        ).catch(() => null);
        const state = (r?.structuredContent as { state?: unknown } | undefined)?.state;
        return state === "ended" || state === "failed";
    }

    // Read as the agent's paid calls read it, so the hold stays for the agent's next extension
    private async landed(
        handle: string,
        t: Tracked,
        step: PaymentStep,
        outcome: Exclude<PayOutcome, { kind: "paid" }>,
        task: string,
        ask: TaskTotals,
    ): Promise<boolean> {
        const pay = this.deps.pay;
        if (outcome.kind !== "unknown" && !spentOutcome(outcome)) {
            const cap = signerCap(outcome);
            // Nothing moved and a later try may pass, and the order is tried so it is never paid
            if (cap === null && movedNothing(outcome) && !lasting.has(outcome.reason)) {
                pay.orders.forget(step.orderId);
                this.retry(handle, t, {
                    why: "unpaid",
                    line: notPaidLine({ kind: "outcome", outcome }),
                });
                return false;
            }
            if (cap === null) {
                this.stop(handle, t, { code: "payment", why: { kind: "outcome", outcome } });
                return false;
            }
            const today = await this.deps.spend.spentToday().catch(() => undefined);
            const totals = await this.deps.tasks.totals(task).catch(() => ask);
            const hit: CapHit = { cap, ask, task: totals };
            if (today !== undefined) hit.today = today;
            this.stop(handle, t, { code: "cap", hit });
            return false;
        }
        const signal = AbortSignal.timeout(statusTimeoutMs);
        const read = await readUnsure(pay.orders, pay.status, step.orderId, signal);
        switch (read) {
            case "paid":
                return true;
            case "settling": {
                const waited = await waitPaid(
                    step.orderId,
                    {
                        status: pay.status,
                        now: this.deps.now,
                        ...(pay.sleep ? { sleep: pay.sleep } : {}),
                    },
                    AbortSignal.timeout(settlingWaitMs + statusTimeoutMs),
                    () => {},
                    settlingWaitMs,
                ).catch(() => "timeout" as const);
                if (waited === "paid") return true;
                if (waited === "expired" || waited === "unknown_order") {
                    pay.orders.forget(step.orderId);
                    this.stop(handle, t, { code: "gone", text: unpaidText(waited, step) });
                    return false;
                }
                pay.orders.markPaid(step.orderId, "unknown");
                this.stop(handle, t, { code: "unsure", step });
                return false;
            }
            case "unread":
                this.stop(handle, t, { code: "unsure", step });
                return false;
            case "review":
                this.stop(handle, t, { code: "review", step });
                return false;
            case "unpaid":
                this.stop(handle, t, { code: "payment", why: { kind: "outcome", outcome } });
                return false;
            case "expired":
            case "unknown_order":
                this.stop(handle, t, { code: "gone", text: unpaidText(read, step) });
                return false;
            case "refunded":
                this.stop(handle, t, { code: "gone", text: unpaidText("closed", step) });
                return false;
        }
    }

    private async extended(
        handle: string,
        t: Tracked,
        result: CallToolResult,
        paid: TaskTotals,
        byHand = false,
        untied = false,
    ): Promise<void> {
        const d = (result.structuredContent as { deadline?: unknown } | undefined)?.deadline;
        const deadline = typeof d === "string" ? Date.parse(d) : NaN;
        // An untied sandbox's ledger holds its mark, not its spend, so no task total is told
        const total = untied
            ? null
            : await this.deps.tasks
                  .totals(handleTask(handle))
                  .catch(() => ({ micros: 0, minutes: 0 }));
        this.deps.log.info("autopay extended", {
            handle: handleTag(handle),
            micros: paid.micros,
            minutes: paid.minutes,
            ...(total ? { taskMicros: total.micros } : {}),
        });
        const cap = dollars(this.deps.settings.taskMicros);
        const task = total === null ? "" : `task: ${usdText(total.micros)} of ${cap} spent`;
        // A payment made by hand at the link is never told as autopay's own
        this.note(
            handle,
            byHand
                ? `This sandbox was extended by ${paid.minutes} min with the order the user paid ` +
                      `at its link (${usdText(paid.micros)}${task && `; ${task}`}).`
                : `Autopay extended this sandbox by ${paid.minutes} min for ` +
                      `${usdText(paid.micros)}${task && ` (${task})`}.`,
        );
        // An untied sandbox is never extended again, so nothing more is scheduled
        if (untied) return;
        if (!Number.isFinite(deadline)) {
            return this.schedule(handle, t, this.deps.now() + retryMs);
        }
        t.deadline = deadline;
        t.parked = null;
        this.deadlines.set(handle, deadline);
        this.schedule(handle, t, deadline - extendLeadMs);
    }
}

// After the text of a payment step, whose first text block is the x402 requirement, else before
export function withNotes(
    result: CallToolResult | InputRequiredResult,
    lines: readonly string[],
): CallToolResult | InputRequiredResult {
    if (lines.length === 0 || isInputRequiredResult(result)) return result;
    const r = result as CallToolResult;
    const text = lines.join("\n");
    const after = paymentRequired(r) !== null;
    const join = (own: string) => (after ? `${own}\n${text}` : `${text}\n${own}`);
    const content = [...r.content];
    const kinds = content.map((c) => c.type);
    const at = after ? kinds.lastIndexOf("text") : kinds.indexOf("text");
    const block = content[at];
    if (block?.type === "text") content[at] = { ...block, text: join(block.text) };
    else content.push({ type: "text", text });
    const out: CallToolResult = { ...r, content };
    const sc = r.structuredContent as { message?: unknown } | undefined;
    if (typeof sc?.message === "string")
        out.structuredContent = { ...sc, message: join(sc.message) };
    return out;
}
