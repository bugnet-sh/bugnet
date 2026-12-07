import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfig } from "@bugnet/gateway/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    Autopay,
    extendLeadMs,
    orderMinutes,
    withNotes,
    type AutopaySettings,
    type Timers,
} from "./autopay.ts";
import type { BridgePay } from "./bridge.ts";
import { routeAllowances } from "./keypay.ts";
import { PaidOrders, type PublicOrderState } from "./orders.ts";
import { solanaMainnet, usdcMint, type OrderPayer, type PayOutcome } from "./pay.ts";
import type { RemoteTools } from "./remote.ts";
import { handleTask, orderTask, TaskLedger } from "./tasks.ts";
import {
    connectBridge,
    drained,
    fakeGateway,
    grantRouter,
    holdWaits,
    recordingLog,
    testHandle,
    testNow,
    testPayOrigin,
    type ConnectedBridge,
} from "./testing/harness.ts";

const handle = testHandle;
const minute = 60_000;
// The first check of a sandbox whose deadline is 10 minutes out
const checkAt = 10 * minute - extendLeadMs;
const morePrice = 3_355;
const claim = "Ab3_".repeat(10) + "xY-";
const iso = (ms: number) => new Date(ms).toISOString();

let dir = "";
const open: (() => Promise<void>)[] = [];

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bugnet-autopay-"));
});

afterEach(async () => {
    for (const close of open.splice(0)) await close();
    await rm(dir, { recursive: true, force: true });
});

/* A clock whose timers run only when the test moves it */

interface Clock {
    now: () => number;
    timers: Timers;
    pending(): number[];
    advance(ms: number, autopay: Autopay): Promise<void>;
    // Moves time without running timers, as a slow call does
    jump(ms: number): void;
}

function fakeClock(start = testNow): Clock {
    let t = start;
    let next = 1;
    const queue: { at: number; fn: () => void; id: number }[] = [];
    return {
        now: () => t,
        timers: {
            set(fn, ms) {
                const id = next++;
                queue.push({ at: t + ms, fn, id });
                return id;
            },
            clear(id) {
                const i = queue.findIndex((q) => q.id === id);
                if (i >= 0) queue.splice(i, 1);
            },
        },
        pending: () => queue.map((q) => q.at - t).sort((a, b) => a - b),
        jump(ms) {
            t += ms;
        },
        async advance(ms, autopay) {
            const end = t + ms;
            for (;;) {
                queue.sort((a, b) => a.at - b.at);
                const due = queue[0];
                if (!due || due.at > end) break;
                queue.shift();
                t = Math.max(t, due.at);
                due.fn();
                await autopay.idle();
            }
            t = end;
        },
    };
}

/* A gateway stand-in with one sandbox, its status, and its paid extensions */

interface Box {
    state: string;
    deadline: number;
    readyAt: number;
    extensions: Record<string, unknown>[];
    // What an extend without an order answers instead of a payment step, for refuseTimes calls
    refuse?: CallToolResult;
    refuseTimes?: number;
}

const more = (over: Record<string, unknown> = {}) => ({
    packageId: "small-10m-more",
    minutes: 10,
    priceUsd: "$0.003355",
    available: true,
    ...over,
});

function ok(fields: Record<string, unknown>): CallToolResult {
    return {
        content: [{ type: "text", text: "fine" }],
        structuredContent: { message: "fine", ...fields },
    };
}

function failed(text: string, fields: Record<string, unknown> = {}): CallToolResult {
    return {
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: { message: text, ...fields },
    };
}

function paymentStepFor(
    orderId: string,
    amount: number,
    kind: string,
    payTo = "P",
    network = solanaMainnet,
    // The gateway gives no claim for an order named without one
    withClaim = true,
): CallToolResult {
    const due = {
        x402Version: 2,
        accepts: [
            {
                scheme: "exact",
                network,
                asset: usdcMint,
                amount: String(amount),
                payTo,
                maxTimeoutSeconds: 60,
                extra: { memo: orderId, feePayer: "F" },
            },
        ],
    };
    const text = `Payment required for order ${orderId}.`;
    return {
        isError: true,
        content: [
            { type: "text", text: JSON.stringify(due) },
            { type: "text", text },
        ],
        structuredContent: {
            ...due,
            message: text,
            orderId,
            payUrl: `${testPayOrigin}/o/${orderId}`,
            ...(withClaim ? { claim } : {}),
            kind,
        },
    };
}

interface StandIn extends RemoteTools {
    calls: { name: string; args: Record<string, unknown> }[];
    orders: Map<string, { paid: boolean; applied: boolean; kind: string }>;
    statusFails: number;
    redeemFails: boolean;
    // What the gateway's extend order asks, when it differs from status's price and wallets
    offer: { amount?: number; payTo?: string; network?: string };
    // What a redeem of a paid extension answers instead of applying it
    redeemAnswer?: CallToolResult;
    // bugnet_stop waits for open, calls reached when it arrives, and throws with fails
    stop: { open?: Promise<void>; reached?: () => void; fails?: boolean };
    // The next extend that opens an order waits for open, once
    nextExtend: { open?: Promise<void>; reached?: () => void };
    // The sandbox an order starts, when it is not the test's own handle
    handles: Map<string, string>;
    // Fields every payment step carries besides the gateway's own
    stepExtra: Record<string, unknown>;
    // Redeems of a paid start that fail at the transport, before any answer
    startRedeemThrows: number;
}

function standIn(clock: Clock, box: Box, tools: Record<string, unknown>[] = []): StandIn {
    let n = 0;
    const withExtra = (step: CallToolResult): CallToolResult => ({
        ...step,
        structuredContent: { ...(step.structuredContent as object), ...r.stepExtra },
    });
    const r: StandIn = {
        calls: [],
        orders: new Map(),
        statusFails: 0,
        redeemFails: false,
        offer: {},
        stop: {},
        nextExtend: {},
        handles: new Map(),
        stepExtra: {},
        startRedeemThrows: 0,
        instructions: () => undefined,
        listTools: async () => tools as never,
        callTool: async (params) => {
            const name = params.name as string;
            const args = (params.arguments ?? {}) as Record<string, unknown>;
            r.calls.push({ name, args });
            if (name === "bugnet_status") {
                if (r.statusFails > 0) {
                    r.statusFails -= 1;
                    throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                }
                return ok({
                    state: box.state,
                    packageId: "small-10m",
                    deadline: iso(box.deadline),
                    usedSeconds: Math.round((clock.now() - box.readyAt) / 1000),
                    extensions: box.extensions,
                });
            }
            const paid = typeof args.orderId === "string" ? r.orders.get(args.orderId) : undefined;
            if (name === "bugnet_extend" || name === "bugnet_x402_budget") {
                const kind = name === "bugnet_extend" ? "extend" : "allowance";
                if (typeof args.orderId === "string") {
                    if (r.redeemFails) {
                        return failed("extend: the sandbox service did not confirm the extension.");
                    }
                    if (r.redeemAnswer) return r.redeemAnswer;
                    if (!paid?.paid) return failed("not paid");
                    if (!paid.applied && kind === "extend") box.deadline += 10 * minute;
                    paid.applied = true;
                    return ok({ orderId: args.orderId, deadline: iso(box.deadline) });
                }
                if (box.refuse && kind === "extend" && (box.refuseTimes ?? 1) > 0) {
                    if (box.refuseTimes !== undefined) box.refuseTimes -= 1;
                    return box.refuse;
                }
                if (kind === "extend" && r.nextExtend.open) {
                    const { open: wait, reached } = r.nextExtend;
                    r.nextExtend = {};
                    reached?.();
                    await wait;
                }
                const id = `ord_${kind}${++n}`;
                r.orders.set(id, { paid: false, applied: false, kind });
                const amount = kind === "extend" ? (r.offer.amount ?? morePrice) : 1_003_000;
                return withExtra(paymentStepFor(id, amount, kind, r.offer.payTo, r.offer.network));
            }
            if (name === "bugnet_start" || name === "bugnet_redeem") {
                if (typeof args.orderId === "string") {
                    // An unpaid named order gets its payment step, with a claim only if one was sent
                    if (!paid?.paid) {
                        const named = args.claim !== undefined;
                        return paymentStepFor(
                            args.orderId,
                            50_000,
                            "start",
                            "P",
                            solanaMainnet,
                            named,
                        );
                    }
                    if (name === "bugnet_start" && r.startRedeemThrows > 0) {
                        r.startRedeemThrows -= 1;
                        throw new Error("connect ECONNRESET 127.0.0.1:443");
                    }
                    const own = r.handles.get(args.orderId) ?? handle;
                    return ok({ handle: own, orderId: args.orderId, deadline: iso(box.deadline) });
                }
                const id = `ord_start${++n}`;
                r.orders.set(id, { paid: false, applied: false, kind: "start" });
                return withExtra(paymentStepFor(id, 50_000, "start"));
            }
            if (name === "bugnet_stop") {
                r.stop.reached?.();
                await r.stop.open;
                if (r.stop.fails) throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                box.state = "ended";
                return ok({ state: "ended" });
            }
            return ok({ ran: name });
        },
    };
    return r;
}

interface FakePayer extends OrderPayer {
    calls: { orderId: string; amountMicros: number; maxMicros: number }[];
    outcome: PayOutcome;
    // A pay waits for open once it was called, and calls reached first
    open?: Promise<void>;
    reached?: () => void;
}

// Pays as the key signer would, marking the stand-in's order paid when the outcome says so
function fakePayer(remote: StandIn): FakePayer {
    const p: FakePayer = {
        calls: [],
        outcome: { kind: "paid" },
        // The key signs at once, so it never waits for a person
        asksPerson: () => false,
        async pay(step, maxMicros) {
            p.calls.push({ orderId: step.orderId, amountMicros: step.amountMicros, maxMicros });
            p.reached?.();
            await p.open;
            if (p.outcome.kind === "paid") remote.orders.get(step.orderId)!.paid = true;
            return p.outcome;
        },
    };
    return p;
}

const caps = { micros: 5_000_000, minutes: 240 };

const defaults: AutopaySettings = {
    taskMicros: 5_000_000,
    taskMinutes: 240,
    maxPaymentMicros: 5_000_000,
    dailyMicros: 5_000_000,
};

interface Setup {
    clock: Clock;
    box: Box;
    remote: StandIn;
    payer: FakePayer;
    lines: string[];
    tasks: TaskLedger;
    pay: BridgePay;
    autopay: Autopay;
    today: { micros: number; read?: () => void };
    // How long autopay let each gateway call run
    waits: [string, number][];
    // What the order's page answers, over the stand-in's own paid flag
    page: { answer?: (orderId: string) => PublicOrderState | null | "throw" };
}

function build(
    over: { settings?: Partial<AutopaySettings>; box?: Partial<Box>; tools?: object[] } = {},
): Setup {
    const clock = fakeClock();
    const box: Box = {
        state: "ready",
        deadline: clock.now() + 10 * minute,
        readyAt: clock.now(),
        extensions: [more()],
        ...over.box,
    };
    const remote = standIn(clock, box, over.tools as Record<string, unknown>[]);
    const payer = fakePayer(remote);
    const { log, lines } = recordingLog();
    const tasks = new TaskLedger({ dir: join(dir, "tasks"), now: clock.now });
    const today: Setup["today"] = { micros: 0 };
    const waits: Setup["waits"] = [];
    const page: Setup["page"] = {};
    const pay: BridgePay = {
        origin: testPayOrigin,
        payer,
        orders: new PaidOrders(clock.now),
        status: async (id) => {
            const forced = page.answer?.(id);
            if (forced === "throw") throw new Error("order status answered 503");
            if (forced !== undefined) return forced;
            const o = remote.orders.get(id);
            return o === undefined ? null : o.paid ? "paid" : "unpaid";
        },
        sleep: async () => {},
    };
    const autopay = new Autopay({
        settings: { ...defaults, ...over.settings },
        tasks,
        spend: {
            spentToday: async () => {
                today.read?.();
                return today.micros;
            },
        },
        remote,
        pay,
        log,
        now: clock.now,
        timers: clock.timers,
        callSignal: (name, ms) => {
            waits.push([name, ms]);
            return new AbortController().signal;
        },
    });
    return { clock, box, remote, payer, lines, tasks, pay, autopay, today, page, waits };
}

async function started(over: Parameters<typeof build>[0] = {}): Promise<Setup> {
    const s = build(over);
    const result = ok({ handle, orderId: "ord_s", deadline: iso(s.box.deadline) });
    await s.autopay.tieStart("bugnet_start", result);
    await s.autopay.started(handle, result);
    return s;
}

const names = (s: Setup) => s.remote.calls.map((c) => c.name);
const extended = (task: number) =>
    `Autopay extended this sandbox by 10 min for $0.003355 (task: ${usdOf(task)} of $5 spent).`;
const usdOf = (micros: number) =>
    `$${Math.floor(micros / 1e6)}.${String(micros % 1e6)
        .padStart(6, "0")
        .replace(/0+$/, "")
        .padEnd(2, "0")}`;

describe("auto-extend", () => {
    it("extends 4 minutes before the deadline with the -more package and the key, then goes again from the new deadline", async () => {
        expect(extendLeadMs).toBe(4 * minute);
        const s = await started();
        expect(s.clock.pending()).toEqual([10 * minute - extendLeadMs]);
        await s.clock.advance(checkAt - 1, s.autopay);
        expect(s.remote.calls).toEqual([]);
        await s.clock.advance(1, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend", "bugnet_extend"]);
        expect(s.remote.calls[1]!.args).toEqual({
            handle,
            packageId: "small-10m-more",
            confirmPriceUsd: "$0.003355",
        });
        expect(s.remote.calls[2]!.args).toEqual({
            handle,
            packageId: "small-10m-more",
            confirmPriceUsd: "$0.003355",
            orderId: "ord_extend1",
            claim,
        });
        // The key pays no more than the order asks
        expect(s.payer.calls).toEqual([
            { orderId: "ord_extend1", amountMicros: morePrice, maxMicros: morePrice },
        ]);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        expect(s.autopay.takeNotes(handle)).toEqual([extended(morePrice)]);
        expect(s.autopay.takeNotes(handle)).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
        expect(s.clock.pending()).toEqual([10 * minute]);
        await s.clock.advance(10 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(2);
        expect(s.autopay.takeNotes(handle)).toEqual([extended(2 * morePrice)]);
        // The paid order was used, so no hold is left for the agent's next extend
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toBeUndefined();
        const logged = s.lines.join("");
        expect(logged).toContain('"msg":"autopay extended"');
        expect(logged).not.toContain(handle);
    });

    it("stops for good once the agent calls bugnet_stop", async () => {
        const s = await started();
        s.autopay.stopping(handle);
        expect(s.clock.pending()).toEqual([]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: bugnet_stop was called.",
        ]);
        // A later deadline never brings it back
        s.autopay.observe(
            "bugnet_status",
            { handle },
            ok({ deadline: iso(testNow + 60 * minute) }),
        );
        await s.clock.advance(120 * minute, s.autopay);
        expect(s.remote.calls).toEqual([]);
        expect(s.lines.join("")).toContain('"reason":"stop"');
    });

    it.each([
        ["bugnet_status", ["bugnet_status"]],
        ["bugnet_extend", ["bugnet_status", "bugnet_extend"]],
    ])("does not pay once bugnet_stop lands during the check's %s call", async (during, calls) => {
        const s = await started();
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const r = await inner(params, opts);
            if (params.name === during) s.autopay.stopping(handle);
            return r;
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(calls);
        expect(s.payer.calls).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
    });

    it.each([
        ["answers stopping", "stopping"],
        ["fails near the deadline", "fail"],
    ] as const)("adds one note only when a stop lands while status %s", async (_n, how) => {
        const s = await started();
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            if (params.name === "bugnet_status") {
                s.autopay.stopping(handle);
                if (how === "fail") {
                    s.clock.jump(3 * minute);
                    throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                }
                s.box.state = "stopping";
            }
            return inner(params, opts);
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: bugnet_stop was called.",
        ]);
        expect(s.lines.filter((l) => l.includes('"msg":"autopay')).length).toBe(1);
        expect(s.clock.pending()).toEqual([]);
    });

    it("frees the task's hold and pays nothing when bugnet_stop lands while the order is held", async () => {
        const s = await started();
        let reads = 0;
        // The second look at today's spend is the one inside the hold on the order
        s.today.read = () => {
            reads += 1;
            if (reads === 2) s.autopay.stopping(handle);
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(reads).toBe(2);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(s.payer.calls).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
    });

    it("does not extend a sandbox no call used for 20 minutes, and goes on once one does", async () => {
        const s = await started({ box: { deadline: testNow + 30 * minute } });
        await s.clock.advance(30 * minute - extendLeadMs, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.payer.calls).toEqual([]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay did not extend this sandbox, since no call used it for 20 minutes. It " +
                `ends at ${iso(testNow + 30 * minute)}. Call bugnet_extend to add time.`,
        ]);
        expect(s.clock.pending()).toEqual([]);
        // A call naming the sandbox counts as use, so the check runs again at once
        await s.clock.advance(minute, s.autopay);
        s.autopay.touch(handle);
        await s.clock.advance(0, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.box.deadline).toBe(testNow + 40 * minute);
    });

    it("extends a sandbox used 19 minutes ago", async () => {
        const s = await started({ box: { deadline: testNow + 30 * minute } });
        await s.clock.advance(7 * minute, s.autopay);
        s.autopay.touch(handle);
        await s.clock.advance(19 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("stops at task_usd before it opens an order", async () => {
        const s = await started({ settings: { taskMicros: 5_000 } });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        s.autopay.takeNotes(handle);
        s.autopay.touch(handle);
        await s.clock.advance(10 * minute, s.autopay);
        // Status only, no second order
        expect(names(s).slice(3)).toEqual(["bugnet_status"]);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: the next 10 min for $0.003355 would pass " +
                "task_usd ($0.005). This task has spent $0.003355 for 20 paid min so far. It ends " +
                `at ${iso(testNow + 20 * minute)}. To add time now, call bugnet_extend and the ` +
                "user pays that extension by hand at its link. A raised task_usd in " +
                "~/.config/bugnet/mcp.toml (at most 100) applies to sandboxes started after the " +
                "bridge restarts.",
        ]);
        expect(s.clock.pending()).toEqual([]);
        expect(s.lines.join("")).toContain('"cap":"task_usd"');
    });

    it("stops at task_hours, counting the time the sandbox already has", async () => {
        // 10 min used and left at the first check, so one extension fits in 20 min and no more
        const s = await started({ settings: { taskMinutes: 20 } });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        s.autopay.takeNotes(handle);
        await s.clock.advance(10 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.autopay.takeNotes(handle)[0]).toMatch(
            /^Autopay stopped extending this sandbox: the next 10 min for \$0\.003355 would pass task_hours \(0\.33 h\)\. This task has spent \$0\.003355 for 20 paid min so far\./,
        );
    });

    it("counts the start's window toward task_hours once its order is tied to the sandbox", async () => {
        const s = build({ settings: { taskMinutes: 65 } });
        await s.tasks.claim(
            orderTask("ord_s"),
            "ord_s",
            { micros: 20_000, minutes: 60 },
            { micros: 5_000_000, minutes: 240 },
        );
        const result = ok({ handle, orderId: "ord_s", deadline: iso(s.box.deadline) });
        await s.autopay.tieStart("bugnet_start", result);
        await s.autopay.started(handle, result);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 20_000, minutes: 60 });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toEqual([]);
        expect(s.autopay.takeNotes(handle)[0]).toContain("would pass task_hours (1.08 h)");
    });

    it("stops at max_payment_usd", async () => {
        const s = await started({ settings: { maxPaymentMicros: 3_000 } });
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.autopay.takeNotes(handle)[0]).toContain(
            "would pass max_payment_usd ($0.003). This task has spent $0.00 for 10 paid min so far.",
        );
    });

    it("stops at daily_usd", async () => {
        const s = await started();
        s.today.micros = 4_998_000;
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.autopay.takeNotes(handle)[0]).toContain(
            "would pass daily_usd ($5). Payments from this computer's wallet total $4.998 " +
                "today (UTC).",
        );
        expect(s.autopay.takeNotes(handle)).toEqual([]);
    });

    it("stops at the key signer's own daily cap, which another bridge may have reached", async () => {
        const s = await started();
        s.payer.outcome = { kind: "unavailable", reason: "key_daily_cap" };
        s.today.micros = 4_990_000;
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(s.autopay.takeNotes(handle)[0]).toContain("would pass daily_usd ($5)");
        // Nothing moved, so the task gets its dollars back
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
    });

    it("stops at the longest time a sandbox can run, as status or extend says", async () => {
        const s = await started({
            box: { extensions: [more({ available: false, reason: "exceeds_lifetime" })] },
        });
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: it has reached the longest time a " +
                `sandbox can run. It ends at ${iso(testNow + 10 * minute)}. Download what you ` +
                "need before then.",
        ]);
        const t = await started({
            box: {
                refuse: failed(
                    "extend: that would pass the longest time a sandbox can run, download what " +
                        "you need before the deadline.",
                ),
            },
        });
        await t.clock.advance(checkAt, t.autopay);
        expect(names(t)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(t.payer.calls).toEqual([]);
        expect(t.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: it has reached the longest time a " +
                `sandbox can run. It ends at ${iso(testNow + 10 * minute)}. Download what you ` +
                "need before then.",
        ]);
        expect(t.clock.pending()).toEqual([]);
    });

    it("stops for good after a payment that may have moved money, and keeps it counted", async () => {
        const s = await started();
        s.payer.outcome = { kind: "declined", reason: "settle_failed" };
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox. The wallet on this computer did not pay: " +
                `Payments refused the payment (settle_failed). It ends at ${iso(testNow + 10 * minute)}.`,
        ]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
        // The user extended it by hand and the agent goes on using it, still no autopay
        s.payer.outcome = { kind: "paid" };
        s.box.deadline = testNow + 60 * minute;
        s.autopay.observe("bugnet_status", { handle }, ok({ deadline: iso(s.box.deadline) }));
        await s.clock.advance(40 * minute, s.autopay);
        s.autopay.touch(handle);
        await s.clock.advance(20 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.remote.calls.filter((c) => c.name === "bugnet_status")).toHaveLength(1);
    });

    it.each([
        ["key_fetch", { kind: "unavailable", reason: "key_fetch" }],
        ["key_unreachable", { kind: "unavailable", reason: "key_unreachable" }],
        ["payment_invalid", { kind: "declined", reason: "payment_invalid" }],
    ] as const)(
        "tries again after a %s refusal that moved nothing, and the agent's extension is autopaid",
        async (_n, outcome) => {
            const s = await started();
            const b = await bridgeWith(s);
            s.payer.outcome = outcome;
            await s.clock.advance(checkAt, s.autopay);
            expect(s.clock.pending()).toEqual([30_000]);
            expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
            // The refused order is not held on a link, so the agent's own call pays a new one
            s.payer.outcome = { kind: "paid" };
            const r = await b.client.callTool({
                name: "bugnet_extend",
                arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
            });
            expect(r.isError).toBeFalsy();
            expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_extend1", "ord_extend2"]);
            await s.clock.advance(30_000, s.autopay);
            expect(s.payer.calls).toHaveLength(2);
        },
    );

    it.each([
        ["key_pay_to", "the wallet key could not pay it (key_pay_to)"],
        ["key_network", "the wallet key could not pay it (key_network)"],
        ["key_price", "the wallet key could not pay it (key_price)"],
    ])(
        "stops for good on the key's %s refusal, which a retry cannot fix",
        async (reason, cause) => {
            const s = await started();
            s.payer.outcome = { kind: "declined", reason };
            await s.clock.advance(checkAt, s.autopay);
            expect(s.autopay.takeNotes(handle)).toEqual([
                "Autopay stopped extending this sandbox. The wallet on this computer did not pay: " +
                    `${cause}. It ends at ${iso(testNow + 10 * minute)}.`,
            ]);
            expect(s.clock.pending()).toEqual([]);
        },
    );

    it("keeps an unsure payment counted, and redeems it once its page says paid", async () => {
        const s = await started();
        s.payer.outcome = { kind: "unknown" };
        // The wallet's answer was lost, but the payment landed
        const pay = s.payer.pay.bind(s.payer);
        s.payer.pay = async (step, max, note) => {
            const o = await pay(step, max, note);
            s.remote.orders.get(step.orderId)!.paid = true;
            return o;
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend", "bugnet_extend"]);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
    });

    it("never pays an extension twice when its redeem is lost, and holds it for the agent", async () => {
        const s = await started();
        s.remote.redeemFails = true;
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        const [line] = s.autopay.takeNotes(handle);
        expect(line).toContain(
            "it paid order ord_extend1 for more time, but the extension was not confirmed",
        );
        expect(line).toContain(`claim "${claim}"`);
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toEqual(
            expect.objectContaining({ orderId: "ord_extend1", state: "paid" }),
        );
        await s.clock.advance(60 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("opens no order while an extension of this sandbox is paid but not yet applied", async () => {
        const s = await started();
        const key = `extend\0${handle}\0small-10m-more`;
        s.pay.orders.see(key, {
            tool: "bugnet_extend",
            orderId: "ord_agent",
            claim,
            payUrl: `${testPayOrigin}/o/ord_agent`,
            amountMicros: morePrice,
        });
        s.pay.orders.markPaid("ord_agent", "paid");
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.payer.calls).toEqual([]);
        expect(s.clock.pending()).toEqual([30_000]);
    });

    it("takes the gateway's own exceeds_lifetime reason on an extend refusal", async () => {
        const s = await started({
            box: { refuse: failed("extend: no more time", { reason: "exceeds_lifetime" }) },
        });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain(
            "it has reached the longest time a sandbox can run",
        );
        expect(s.clock.pending()).toEqual([]);
    });

    it.each([
        [
            "a slow gateway that charged nothing",
            "extend: Bugnet answered slowly, so nothing was charged. Calling bugnet_extend again extends it.",
        ],
        ["a price that moved", "extend: small-10m-more costs $0.004, tell the user that price."],
    ])("tries again after %s, then extends", async (_n, refusal) => {
        const s = await started({ box: { refuse: failed(refusal), refuseTimes: 1 } });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toEqual([]);
        expect(s.clock.pending()).toEqual([30_000]);
        await s.clock.advance(30_000, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
    });

    it("tries again after a ledger it could not read once", async () => {
        const s = await started();
        let reads = 0;
        s.today.read = () => {
            reads += 1;
            if (reads === 1) throw new Error("EIO");
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toEqual([]);
        await s.clock.advance(30_000, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("parks, never stops, on a refusal that lasts, and goes on at a later deadline", async () => {
        const detail = "extend: small-10m-more does not extend this sandbox.";
        const s = await started({ box: { refuse: failed(detail) } });
        await s.clock.advance(10 * minute, s.autopay);
        expect(s.payer.calls).toEqual([]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            `Autopay did not extend this sandbox: the extension was refused (${detail}). It ` +
                `ends at ${iso(testNow + 10 * minute)}. Call bugnet_extend to add time.`,
        ]);
        s.box.refuse = undefined;
        s.box.deadline = testNow + 30 * minute;
        s.autopay.observe("bugnet_status", { handle }, ok({ deadline: iso(s.box.deadline) }));
        s.autopay.touch(handle);
        await s.clock.advance(16 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("opens no order with less than 90 s left", async () => {
        const s = await started({ box: { deadline: testNow + 30 * minute } });
        await s.clock.advance(30 * minute - extendLeadMs, s.autopay);
        s.autopay.takeNotes(handle);
        await s.clock.advance(extendLeadMs - 80_000, s.autopay);
        s.autopay.touch(handle);
        await s.clock.advance(0, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_status"]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay did not extend this sandbox: it is too close to the deadline. It ends at " +
                `${iso(testNow + 30 * minute)}. Call bugnet_extend to add time.`,
        ]);
    });

    it("pays nothing when the order came back with less than 90 s left", async () => {
        const s = await started();
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const r = await inner(params, opts);
            // The gateway took until 60 s before the deadline to open the order
            if (params.name === "bugnet_extend") s.clock.jump(3 * minute);
            return r;
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(s.payer.calls).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
        expect(s.autopay.takeNotes(handle)[0]).toContain("it is too close to the deadline");
    });

    it("keeps a redeem that was applied but answered too late as unconfirmed, for the agent", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const r = await inner(params, opts);
            const a = params.arguments as { orderId?: string };
            if (params.name === "bugnet_extend" && a.orderId && s.clock.now() < s.box.deadline) {
                // Applied, then the bridge's own capped wait ran out past the old deadline
                s.clock.jump(5 * minute);
                throw new Error("The operation was aborted due to timeout");
            }
            return r;
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        const [line] = s.autopay.takeNotes(handle);
        expect(line).toContain("the extension was not confirmed");
        expect(line).not.toContain("ended first");
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toEqual(
            expect.objectContaining({ orderId: "ord_extend1", state: "paid" }),
        );
        s.remote.callTool = inner;
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(r.isError).toBeFalsy();
        expect(s.remote.calls.filter((c) => c.name === "bugnet_extend").at(-1)!.args.orderId).toBe(
            "ord_extend1",
        );
        expect(s.payer.calls).toHaveLength(1);
    });

    it("words a redeem Bugnet refused and refunded without saying the sandbox ended", async () => {
        const s = await started();
        const detail =
            "extend: the price of more time changed. The extension was not applied and the payment is refunded.";
        s.remote.redeemAnswer = failed(detail, { refusal: "abandoned" });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)).toEqual([
            `Autopay stopped extending this sandbox: it paid order ord_extend1 for more time, but ` +
                `Bugnet did not apply it (${detail}). Order ord_extend1 (claim "${claim}") can no ` +
                "longer be used. If it was paid, it is refunded automatically, so do not pay it again.",
        ]);
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toBeUndefined();
    });

    it("takes exceeds_lifetime on a redeem as the lifetime stop, with the refund", async () => {
        const s = await started();
        s.remote.redeemAnswer = failed(
            "extend: that would pass the longest time a sandbox can run. The extension was not applied and the payment is refunded.",
            { refusal: "abandoned", reason: "exceeds_lifetime" },
        );
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: it has reached the longest time a sandbox " +
                `can run. It ends at ${iso(testNow + 10 * minute)}. Download what you need before ` +
                `then. Order ord_extend1 (claim "${claim}") can no longer be used. If it was paid, ` +
                "it is refunded automatically, so do not pay it again.",
        ]);
    });

    it("reads status for a redeem refusal that names no cause, and says ended only when it is", async () => {
        const s = await started();
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const a = params.arguments as { orderId?: string };
            if (params.name === "bugnet_extend" && a.orderId) {
                s.box.state = "ended";
                return failed("extend: the sandbox is not ready.");
            }
            return inner(params, opts);
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain("but the sandbox ended first");
        expect(names(s).filter((n) => n === "bugnet_status")).toHaveLength(2);
    });

    it("keeps the hold on a claim_mismatch redeem refusal, which says nothing of the order", async () => {
        const s = await started();
        s.remote.redeemAnswer = failed("extend: that claim is not this order's.", {
            refusal: "claim_mismatch",
        });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain("the extension was not confirmed");
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toEqual(
            expect.objectContaining({ orderId: "ord_extend1" }),
        );
    });

    it("gives no call more time than is left before the deadline", async () => {
        const s = await started({ box: { deadline: testNow + 30 * minute } });
        await s.clock.advance(30 * minute - extendLeadMs, s.autopay);
        s.autopay.takeNotes(handle);
        s.waits.length = 0;
        // Touched with 100 s left, the extend may wait 100 s, not its own 150
        await s.clock.advance(extendLeadMs - 100_000, s.autopay);
        s.autopay.touch(handle);
        await s.clock.advance(0, s.autopay);
        expect(s.waits.slice(0, 2)).toEqual([
            ["bugnet_status", 30_000],
            ["bugnet_extend", 100_000],
        ]);
        // With 20 s left even status waits only 20 s, and no order is opened
        const t = await started({ box: { deadline: testNow + 30 * minute } });
        await t.clock.advance(30 * minute - extendLeadMs, t.autopay);
        t.waits.length = 0;
        await t.clock.advance(extendLeadMs - 20_000, t.autopay);
        t.autopay.touch(handle);
        await t.clock.advance(0, t.autopay);
        expect(t.waits).toEqual([["bugnet_status", 20_000]]);
    });

    it("tells the agent a paid order is refunded when the sandbox ended before its redeem", async () => {
        const s = await started();
        s.remote.redeemAnswer = failed(
            "extend: this sandbox has ended and everything in it was deleted. Quote and start a new one.",
        );
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: it paid order ord_extend1 for more time, " +
                "but the sandbox ended first. Order ord_extend1 (claim " +
                `"${claim}") can no longer be used. If it was paid, it is refunded ` +
                "automatically, so do not pay it again.",
        ]);
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toBeUndefined();
    });

    it.each([
        [
            "asks more than status's price",
            { amount: 4_000_000 },
            {},
            "the order asks $4.00 USDC, more than the confirmed $0.003355",
        ],
        [
            "pays a wallet the settings do not pin",
            {},
            { payTo: ["Pinned"], allowancePayTo: [] },
            "the order pays a wallet that ~/.config/bugnet/mcp.toml does not pin",
        ],
        [
            "is on another network",
            { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" },
            {},
            "the order is not for USDC on Solana mainnet",
        ],
    ] as const)("pays nothing for an extension order that %s", async (_n, offer, pins, cause) => {
        const s = await started();
        s.remote.offer = offer;
        if ("payTo" in pins) s.pay.pins = pins;
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
        expect(s.autopay.takeNotes(handle)).toEqual([
            `Autopay stopped extending this sandbox. The wallet on this computer did not ` +
                `pay: ${cause}. It ends at ${iso(testNow + 10 * minute)}.`,
        ]);
    });

    it("never sets a deadline earlier than one a result already showed", async () => {
        const s = await started();
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const r = await inner(params, opts);
            if (params.name === "bugnet_status") {
                // The agent's extension lands while the check's status answer, an old one, is on its way
                s.autopay.observe(
                    "bugnet_extend",
                    { handle },
                    ok({ deadline: iso(testNow + 20 * minute) }),
                );
            }
            return r;
        };
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.payer.calls).toEqual([]);
        expect(s.clock.pending()).toEqual([20 * minute - extendLeadMs - checkAt]);
    });

    it("opens no order while a paid extension of another package for this sandbox waits", async () => {
        const s = await started();
        s.pay.orders.see(`extend\0${handle}\0other-10m-more`, {
            tool: "bugnet_extend",
            orderId: "ord_agent",
            claim,
            payUrl: `${testPayOrigin}/o/ord_agent`,
            amountMicros: morePrice,
        });
        s.pay.orders.markPaid("ord_agent", "paid");
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.clock.pending()).toEqual([30_000]);
    });

    it("opens no second order while the agent's unsure payment may have landed", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unknown", by: "key" };
        s.page.answer = () => "throw";
        const agent = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(text(agent)).toContain("Order ord_extend1 is not paid yet");
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.remote.calls.filter((c) => c.name === "bugnet_extend")).toHaveLength(1);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay did not extend this sandbox: the payment for order ord_extend1 may still " +
                "land, so it opens no second order. The next bugnet_extend for this sandbox uses " +
                `that order if it did. It ends at ${iso(testNow + 10 * minute)}.`,
        ]);
        // It did land, and the agent's next call redeems that same order
        s.page.answer = undefined;
        s.remote.orders.get("ord_extend1")!.paid = true;
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(r.isError).toBeFalsy();
        expect(s.payer.calls).toHaveLength(1);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
    });

    it("redeems the agent's unsure payment itself once its page says paid", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unknown", by: "key" };
        s.page.answer = () => "throw";
        await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        s.page.answer = undefined;
        s.remote.orders.get("ord_extend1")!.paid = true;
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        expect(s.remote.calls.filter((c) => c.name === "bugnet_extend").at(-1)!.args).toEqual({
            handle,
            packageId: "small-10m-more",
            confirmPriceUsd: "$0.003355",
            orderId: "ord_extend1",
            claim,
        });
        expect(s.autopay.takeNotes(handle)[0]).toMatch(/^Autopay extended this sandbox by 10 min/);
    });

    it("stops when the sandbox is no longer running", async () => {
        const s = await started();
        s.box.state = "ended";
        await s.clock.advance(checkAt, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay stopped extending this sandbox: it is no longer running (ended).",
        ]);
    });

    it("waits for the new deadline when the agent already extended", async () => {
        const s = await started();
        // The agent's own extension moved the deadline, which its result shows
        s.box.deadline = testNow + 20 * minute;
        s.autopay.observe(
            "bugnet_extend",
            { handle, packageId: "small-10m-more" },
            ok({ deadline: iso(s.box.deadline) }),
        );
        expect(s.clock.pending()).toEqual([20 * minute - extendLeadMs]);
        // A deadline the bridge never saw is read from status at the check
        s.box.deadline = testNow + 30 * minute;
        await s.clock.advance(20 * minute - extendLeadMs, s.autopay);
        expect(names(s)).toEqual(["bugnet_status"]);
        expect(s.clock.pending()).toEqual([10 * minute]);
    });

    it("retries a gateway that does not answer, and gives up near the deadline", async () => {
        const s = await started();
        s.remote.statusFails = 2;
        await s.clock.advance(checkAt, s.autopay);
        expect(s.clock.pending()).toEqual([30_000]);
        await s.clock.advance(30_000, s.autopay);
        expect(s.payer.calls).toEqual([]);
        // The second failure left 3.5 min, room for one more try 30 s later, which lands
        await s.clock.advance(30_000, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
        const t = await started();
        t.remote.statusFails = 10;
        await t.clock.advance(10 * minute, t.autopay);
        expect(t.payer.calls).toEqual([]);
        expect(t.autopay.takeNotes(handle)).toEqual([
            "Autopay did not extend this sandbox: Bugnet's gateway did not answer. It ends at " +
                `${iso(testNow + 10 * minute)}. Call bugnet_extend to add time.`,
        ]);
    });

    it("keeps the task's budget across a bridge restart", async () => {
        const s = await started({ settings: { taskMicros: 7_000 } });
        await s.clock.advance(checkAt, s.autopay);
        await s.clock.advance(10 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(2);
        // A new process with the same ledger folder, tracking the same sandbox
        const tasks = new TaskLedger({ dir: join(dir, "tasks"), now: s.clock.now });
        expect(await tasks.totals(handleTask(handle))).toEqual({
            micros: 2 * morePrice,
            minutes: 20,
        });
        const again = new Autopay({
            settings: { ...defaults, taskMicros: 7_000 },
            tasks,
            spend: { spentToday: async () => 0 },
            remote: s.remote,
            pay: s.pay,
            log: recordingLog().log,
            now: s.clock.now,
            timers: s.clock.timers,
        });
        s.autopay.close();
        await again.started(handle, ok({ handle, deadline: iso(s.box.deadline) }));
        again.touch(handle);
        await s.clock.advance(10 * minute, again);
        expect(s.payer.calls).toHaveLength(2);
        expect(again.takeNotes(handle)[0]).toContain("would pass task_usd ($0.007)");
    });
});

describe("the minutes an order buys", () => {
    const result = (sc: Record<string, unknown> = {}) => ok(sc);

    it("counts a start in 10-minute blocks, never from the package id", () => {
        const start = (args: Record<string, unknown>, sc: Record<string, unknown> = {}) =>
            orderMinutes("bugnet_start", { packageId: "dev-edge-64m", ...args }, result(sc));
        expect(start({})).toBe(10);
        expect(start({ minutes: 10 })).toBe(10);
        expect(start({ minutes: 25 })).toBe(30);
        expect(start({ minutes: 64 })).toBe(70);
        // The window the gateway names wins when it is longer
        expect(start({ minutes: 25 }, { minutes: 60 })).toBe(60);
        expect(start({}, { minutes: 30 })).toBe(30);
    });

    it("counts an extension as status lists it, and an allowance as no time", () => {
        expect(orderMinutes("bugnet_extend", { packageId: "dev-edge-64m-more" }, result())).toBe(
            10,
        );
        expect(orderMinutes("bugnet_extend", { packageId: "x-more" }, result(), 20)).toBe(20);
        expect(
            orderMinutes("bugnet_extend", { packageId: "x-more" }, result({ minutes: 30 }), 20),
        ).toBe(30);
        expect(orderMinutes("bugnet_x402_budget", { handle }, result())).toBe(0);
    });

    it("answers null, so autopay pays nothing, for minutes it cannot read", () => {
        expect(
            orderMinutes("bugnet_start", { packageId: "small-10m", minutes: "60" }, result()),
        ).toBeNull();
        expect(
            orderMinutes("bugnet_start", { packageId: "small-10m", minutes: 0 }, result()),
        ).toBeNull();
        expect(
            orderMinutes("bugnet_start", { packageId: "small-10m", minutes: Infinity }, result()),
        ).toBeNull();
    });
});

describe("notes on results", () => {
    it("lead a result's text and message, and follow a payment step's", () => {
        const r = withNotes(ok({ jobId: "j" }), ["one", "two"]) as CallToolResult;
        expect(r.content).toEqual([{ type: "text", text: "one\ntwo\nfine" }]);
        expect(r.structuredContent).toEqual({ message: "one\ntwo\nfine", jobId: "j" });
        const step = withNotes(paymentStepFor("ord_x", 1, "extend"), ["one"]) as CallToolResult;
        expect((step.content[0] as { text: string }).text).toMatch(/^\{/);
        expect((step.content[1] as { text: string }).text).toBe(
            "Payment required for order ord_x.\none",
        );
        const same = ok({});
        expect(withNotes(same, [])).toBe(same);
    });
});

/* Through the bridge */

function latch(): { promise: Promise<void>; open: () => void } {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { promise, open };
}

async function bridgeWith(s: Setup, autopay = true): Promise<ConnectedBridge> {
    const b = await connectBridge({
        remote: s.remote,
        deps: { pay: s.pay, ...(autopay ? { autopay: s.autopay } : {}), now: s.clock.now },
    });
    open.push(b.close);
    return b;
}

const text = (r: unknown) =>
    ((r as CallToolResult).content as { type: string; text?: string }[])
        .map((c) => c.text ?? "")
        .join("\n");

describe("the bridge under autopay", () => {
    it("drops the approval prompt from the three paid tools, and only under autopay", async () => {
        const gw = await fakeGateway(grantRouter, {
            config: testConfig('listen_addr = "127.0.0.1:0"\n[x402]\nenabled = true'),
        });
        open.push(gw.close);
        const direct = new Client({ name: "direct", version: "0" });
        await direct.connect(new StreamableHTTPClientTransport(new URL(gw.url)));
        open.push(() => direct.close());
        const theirs = (await direct.listTools()).tools;
        const paid = ["bugnet_extend", "bugnet_start", "bugnet_x402_budget"];
        const flagged = (tools: typeof theirs) =>
            tools
                .filter((t) => t._meta?.["anthropic/requiresUserInteraction"] === true)
                .map((t) => t.name)
                .sort();
        expect(flagged(theirs)).toEqual(expect.arrayContaining(paid));
        const list = async (autopay: boolean) => {
            const s = build();
            const b = await connectBridge({
                gateway: gw.url,
                deps: { pay: s.pay, ...(autopay ? { autopay: s.autopay } : {}) },
            });
            open.push(b.close);
            return (await b.client.listTools()).tools;
        };
        const plain = await list(false);
        const expected = theirs.filter((t) => t.name !== "bugnet_secret_put_grant");
        expect(JSON.stringify(plain.slice(0, -1))).toBe(JSON.stringify(expected));
        const auto = await list(true);
        // Exactly the three paid tools lose the flag
        expect(flagged(plain).filter((n) => !flagged(auto).includes(n))).toEqual(paid);
        for (const name of paid) {
            const tool = auto.find((t) => t.name === name);
            expect(tool, name).toBeDefined();
            expect(tool!._meta?.["anthropic/requiresUserInteraction"], name).toBeUndefined();
        }
        // Every other tool, and every other field, is as the gateway lists it
        const strip = (tools: typeof theirs) =>
            tools.map((t) => {
                const copy = { ...t, _meta: { ...t._meta } };
                delete copy._meta["anthropic/requiresUserInteraction"];
                return copy;
            });
        expect(strip(auto)).toEqual(strip(plain));
        expect(auto.filter((t) => t._meta?.["anthropic/requiresUserInteraction"])).toEqual(
            plain.filter(
                (t) =>
                    t._meta?.["anthropic/requiresUserInteraction"] &&
                    !["bugnet_start", "bugnet_extend", "bugnet_x402_budget"].includes(t.name),
            ),
        );
    });

    it("pays a start with the key, ties its order to the sandbox and extends it later", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.06" },
        });
        expect(r.isError).toBeFalsy();
        expect((r.structuredContent as { handle: string }).handle).toBe(handle);
        // Pay may pay no more than the order asks, below the confirmed price
        expect(s.payer.calls).toEqual([
            { orderId: "ord_start1", amountMicros: 50_000, maxMicros: 50_000 },
        ]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 50_000, minutes: 10 });
        expect(await s.tasks.totals(orderTask("ord_start1"))).toEqual({ micros: 0, minutes: 0 });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(2);
        // The next call that names the sandbox carries the line, once
        const exec = await b.client.callTool({
            name: "bugnet_exec",
            arguments: { handle, cmd: "ls" },
        });
        expect(text(exec)).toBe(`${extended(50_000 + morePrice)}\nfine`);
        expect((exec.structuredContent as { message: string }).message).toBe(
            `${extended(50_000 + morePrice)}\nfine`,
        );
        const again = await b.client.callTool({
            name: "bugnet_exec",
            arguments: { handle, cmd: "ls" },
        });
        expect(text(again)).toBe("fine");
    });

    it.each([
        [
            "bugnet_extend",
            { packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
            "$0.003355",
        ],
        ["bugnet_x402_budget", { amountUsd: "1.00", confirmPriceUsd: "1.003" }, "$1.003"],
    ] as const)(
        "answers %s plainly at task_usd, with the link the user may still pay by hand",
        async (tool, extra, price) => {
            const s = await started({ settings: { taskMicros: 3_000 } });
            const b = await bridgeWith(s);
            const args = { handle, ...extra };
            const r = await b.client.callTool({ name: tool, arguments: args });
            expect(r.isError).toBe(true);
            const kind = tool === "bugnet_extend" ? "extend" : "allowance";
            const id = `ord_${kind}1`;
            const minutes = tool === "bugnet_extend" ? " for 10 min" : "";
            // An extension counts the sandbox's own 10 paid minutes, an allowance buys no time
            const paidMin = tool === "bugnet_extend" ? 10 : 0;
            expect(text(r).split("\n").slice(0, 6)).toEqual([
                `Autopay did not pay order ${id}: it would pass task_usd ($0.003).`,
                `This task has spent $0.00 for ${paidMin} paid min so far, and the order asks ${price}${minutes}.`,
                `This sandbox ends at ${iso(testNow + 10 * minute)}.`,
                "A raised task_usd in ~/.config/bugnet/mcp.toml (at most 100) applies to " +
                    "sandboxes started after the bridge restarts.",
                "The user may still pay this one order by hand at its link.",
                `Pay ${price} USDC here: ${testPayOrigin}/o/${id}`,
            ]);
            expect(s.payer.calls).toEqual([]);
            // The same terms get the same order and the same answer, never a payment
            const again = await b.client.callTool({ name: tool, arguments: args });
            expect(text(again)).toBe(text(r));
            expect(s.remote.calls.filter((c) => c.name === tool)).toHaveLength(1);
            expect(s.payer.calls).toEqual([]);
        },
    );

    it("answers plainly when the key signer refuses for its daily cap", async () => {
        const s = build();
        s.payer.outcome = { kind: "unavailable", reason: "key_daily_cap" };
        s.today.micros = 4_900_000;
        // Another bridge spends in between the bridge's check and the key's own
        const pay = s.payer.pay.bind(s.payer);
        s.payer.pay = async (step, max, note) => {
            s.today.micros = 4_990_000;
            return pay(step, max, note);
        };
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        // The bridge's own check saw room, another bridge took it before the key signed
        expect(s.payer.calls).toHaveLength(1);
        expect(text(r).split("\n").slice(0, 4)).toEqual([
            "Autopay did not pay order ord_start1: it would pass daily_usd ($5).",
            "Payments from this computer's wallet total $4.99 today (UTC), and the order asks $0.05.",
            "daily_usd counts again from 0 at the next UTC day. A raised daily_usd in " +
                "~/.config/bugnet/mcp.toml (at most 100) applies to sandboxes started after the " +
                "bridge restarts.",
            "The user may still pay this one order by hand at its link.",
        ]);
        expect(await s.tasks.totals(orderTask("ord_start1"))).toEqual({ micros: 0, minutes: 0 });
    });

    it("holds the agent's extension until a running check is done, then goes on", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const gate = latch();
        s.payer.open = gate.promise;
        const reached = new Promise<void>((resolve) => {
            s.payer.reached = resolve;
        });
        const checking = s.clock.advance(checkAt, s.autopay);
        await reached;
        const notes: string[] = [];
        const noted = latch();
        const agent = b.client.callTool(
            {
                name: "bugnet_extend",
                arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
            },
            {
                onprogress: (p) => {
                    notes.push(p.message ?? "");
                    noted.open();
                },
            },
        );
        await noted.promise;
        // The agent's call waits, so no second order is opened while autopay pays the first
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend"]);
        expect(notes).toEqual(["waiting for autopay's extension of this sandbox"]);
        s.payer.reached = undefined;
        gate.open();
        await checking;
        const r = await agent;
        expect(r.isError).toBeFalsy();
        expect(s.remote.calls.map((c) => [c.name, c.args.orderId])).toEqual([
            ["bugnet_status", undefined],
            ["bugnet_extend", undefined],
            ["bugnet_extend", "ord_extend1"],
            // The agent's own order, then the paid time its payment checks, then its redeem
            ["bugnet_extend", undefined],
            ["bugnet_status", undefined],
            ["bugnet_extend", "ord_extend2"],
        ]);
        expect(s.box.deadline).toBe(testNow + 30 * minute);
    });

    it("lets the agent cancel its extension while it waits behind a check", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const gate = latch();
        s.payer.open = gate.promise;
        const reached = new Promise<void>((resolve) => {
            s.payer.reached = resolve;
        });
        const checking = s.clock.advance(checkAt, s.autopay);
        await reached;
        const cancel = new AbortController();
        // A call that waits behind a check says so in its first progress note
        const waiting = latch();
        const agent = b.client.callTool(
            {
                name: "bugnet_extend",
                arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
            },
            { signal: cancel.signal, onprogress: () => waiting.open() },
        );
        await waiting.promise;
        cancel.abort();
        await expect(agent).rejects.toThrow();
        s.payer.reached = undefined;
        gate.open();
        await checking;
        // The cancelled call sent nothing, and holds no later check off
        expect(names(s)).toEqual(["bugnet_status", "bugnet_extend", "bugnet_extend"]);
        await s.clock.advance(10 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(2);
    });

    it("skips its check while the agent's own extension is under way, and reads the deadline again", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const gate = latch();
        s.payer.open = gate.promise;
        const reached = new Promise<void>((resolve) => {
            s.payer.reached = resolve;
        });
        const agent = b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        await reached;
        await s.clock.advance(checkAt, s.autopay);
        // The agent's order and its paid-time read, and nothing from the check
        expect(names(s)).toEqual(["bugnet_extend", "bugnet_status"]);
        expect(s.clock.pending()).toEqual([30_000]);
        gate.open();
        await agent;
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        await s.clock.advance(30_000, s.autopay);
        // The new deadline is read, and the next check waits for it
        expect(s.payer.calls).toHaveLength(1);
        expect(s.clock.pending()).toEqual([20 * minute - extendLeadMs - checkAt - 30_000]);
    });

    it("skips its check while the agent's extension waits for its order", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const gate = latch();
        const reached = new Promise<void>((resolve) => {
            s.remote.nextExtend = { open: gate.promise, reached: resolve };
        });
        const agent = b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        await reached;
        await s.clock.advance(checkAt, s.autopay);
        // The check reads nothing while the agent's extension is under way
        expect(names(s)).toEqual(["bugnet_extend"]);
        gate.open();
        await agent;
        expect(s.payer.calls).toHaveLength(1);
    });

    it.each([
        [
            "the page cannot be read",
            (): "throw" => "throw",
            "Autopay stopped extending this sandbox: it cannot tell yet whether its payment for " +
                "order ord_extend1 landed, so it pays nothing more. The next bugnet_extend for " +
                "this sandbox uses that order if it did.",
        ],
        [
            "the page says review",
            (): PublicOrderState => "review",
            "Autopay stopped extending this sandbox: its payment for order ord_extend1 is being " +
                "checked by hand, so it pays nothing more. Tell the user before paying again.",
        ],
        [
            "the page stays settling",
            (): PublicOrderState => "settling",
            "Autopay stopped extending this sandbox: it cannot tell yet whether its payment for " +
                "order ord_extend1 landed, so it pays nothing more. The next bugnet_extend for " +
                "this sandbox uses that order if it did.",
        ],
    ] as const)(
        "keeps an unsure auto-extend payment held when %s, for the agent's next extension",
        async (_n, answer, line) => {
            const s = await started();
            const b = await bridgeWith(s);
            s.payer.outcome = { kind: "unknown", by: "key" };
            s.page.answer = answer;
            await s.clock.advance(checkAt, s.autopay);
            expect(s.autopay.takeNotes(handle)).toEqual([
                `${line} It ends at ${iso(testNow + 10 * minute)}.`,
            ]);
            // The payment did land, and the page now says so
            s.page.answer = undefined;
            s.remote.orders.get("ord_extend1")!.paid = true;
            const r = await b.client.callTool({
                name: "bugnet_extend",
                arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
            });
            expect(r.isError).toBeFalsy();
            expect(s.remote.calls.filter((c) => c.name === "bugnet_extend")).toEqual([
                {
                    name: "bugnet_extend",
                    args: { handle, packageId: "small-10m-more", confirmPriceUsd: "$0.003355" },
                },
                expect.objectContaining({
                    args: expect.objectContaining({ orderId: "ord_extend1" }),
                }),
            ]);
            expect(s.payer.calls).toHaveLength(1);
            expect(s.box.deadline).toBe(testNow + 20 * minute);
        },
    );

    it("keeps an unsure payment the page calls review held, and opens no new order", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unknown", by: "key" };
        s.page.answer = () => "review";
        await s.clock.advance(checkAt, s.autopay);
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(text(r)).toContain("Order ord_extend1 is closed");
        expect(s.remote.calls.filter((c) => c.name === "bugnet_extend")).toHaveLength(1);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("drops an unsure payment's hold only when its order expired", async () => {
        const s = await started();
        s.payer.outcome = { kind: "unknown", by: "key" };
        s.page.answer = () => "expired";
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toBe(
            "Autopay stopped extending this sandbox: Order ord_extend1 expired before it was " +
                "paid, so nothing was charged. Call bugnet_extend again for a new order. It ends " +
                `at ${iso(testNow + 10 * minute)}.`,
        );
        expect(s.pay.orders.heldFor(`extend\0${handle}\0small-10m-more`)).toBeUndefined();
    });

    it("counts bugnet_stop the moment it is sent, so a check during the stop pays nothing", async () => {
        const s = await started({ box: { deadline: testNow + 30 * minute } });
        const b = await bridgeWith(s);
        // No call for 20 minutes parks the sandbox as idle at its check
        await s.clock.advance(30 * minute - extendLeadMs, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain("no call used it for 20 minutes");
        let open = () => {};
        s.remote.stop.open = new Promise<void>((resolve) => {
            open = resolve;
        });
        const reached = new Promise<void>((resolve) => {
            s.remote.stop.reached = resolve;
        });
        const stopping = b.client.callTool({ name: "bugnet_stop", arguments: { handle } });
        await reached;
        // The stop is still at the gateway, and no check may run meanwhile
        expect(s.clock.pending()).toEqual([]);
        await s.clock.advance(30_000, s.autopay);
        open();
        const r = await stopping;
        expect(text(r)).toBe(
            "Autopay stopped extending this sandbox: bugnet_stop was called.\nfine",
        );
        expect(names(s).filter((n) => n !== "bugnet_stop")).toEqual(["bugnet_status"]);
        expect(s.payer.calls).toEqual([]);
    });

    it("stops auto-extend for a bugnet_stop that never reached the gateway", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.remote.stop.fails = true;
        const r = await b.client.callTool({ name: "bugnet_stop", arguments: { handle } });
        expect(text(r)).toBe(
            "Autopay stopped extending this sandbox: bugnet_stop was called.\n" +
                "Bugnet's gateway did not answer, a retry may work.",
        );
        await s.clock.advance(30 * minute, s.autopay);
        expect(names(s)).toEqual(["bugnet_stop"]);
        expect(s.payer.calls).toEqual([]);
    });

    it.each([
        ["bugnet_extend", { packageId: "small-10m-more", confirmPriceUsd: "0.003355" }],
        ["bugnet_x402_budget", { amountUsd: "1.00", confirmPriceUsd: "1.003" }],
    ] as const)(
        "pays nothing with no click for %s on a sandbox it did not start",
        async (tool, extra) => {
            const s = build();
            const b = await bridgeWith(s);
            const r = await b.client.callTool({
                name: tool,
                arguments: { handle: "sbx_" + "q".repeat(26), ...extra },
            });
            expect(s.payer.calls).toEqual([]);
            expect(text(r).split("\n")[0]).toBe(
                "The wallet on this computer did not pay: autopay pays only for sandboxes this " +
                    "bridge started.",
            );
        },
    );

    it("pays nothing with no click for a start order it did not open, nor trusts its sandbox", async () => {
        const s = build();
        const started = new Set<string>();
        const b = await connectBridge({
            remote: s.remote,
            deps: { pay: s.pay, autopay: s.autopay, now: s.clock.now, started },
        });
        open.push(b.close);
        const foreign = { orderId: "ord_theirs", claim };
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05", ...foreign };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(s.payer.calls).toEqual([]);
        expect(text(r).split("\n")[0]).toBe(
            "The wallet on this computer did not pay: autopay pays only for sandboxes this " +
                "bridge started.",
        );
        // Paid by someone else, its sandbox is never this bridge's own
        s.remote.orders.set("ord_theirs", { paid: true, applied: false, kind: "start" });
        const done = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((done.structuredContent as { handle: string }).handle).toBe(handle);
        expect(started.has(handle)).toBe(false);
        await s.clock.advance(30 * minute, s.autopay);
        expect(names(s).filter((n) => n === "bugnet_status")).toEqual([]);
    });

    it("never adopts a foreign order first named without its claim", async () => {
        const s = build();
        const started = new Set<string>();
        const b = await connectBridge({
            remote: s.remote,
            deps: { pay: s.pay, autopay: s.autopay, now: s.clock.now, started },
        });
        open.push(b.close);
        const theirs = "sbx_" + "t".repeat(26);
        s.remote.orders.set("ord_theirs", { paid: false, applied: false, kind: "start" });
        s.remote.handles.set("ord_theirs", theirs);
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        // The gateway answers a claimless step for an order named with no claim
        const bare = await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: "ord_theirs" },
        });
        expect((bare.structuredContent as { claim?: string }).claim).toBeUndefined();
        const named = { ...args, orderId: "ord_theirs", claim };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        expect(s.payer.calls).toEqual([]);
        expect(text(r).split("\n")[0]).toBe(
            "The wallet on this computer did not pay: autopay pays only for sandboxes this " +
                "bridge started.",
        );
        s.remote.orders.get("ord_theirs")!.paid = true;
        const done = await b.client.callTool({ name: "bugnet_start", arguments: named });
        expect((done.structuredContent as { handle: string }).handle).toBe(theirs);
        expect(started.has(theirs)).toBe(false);
        const ext = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle: theirs, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(text(ext)).toContain("autopay pays only for sandboxes this bridge started");
        expect(s.payer.calls).toEqual([]);
    });

    it("never forwards a held foreign order on a fresh start, nor adopts its sandbox", async () => {
        const s = build();
        const started = new Set<string>();
        const b = await connectBridge({
            remote: s.remote,
            deps: { pay: s.pay, autopay: s.autopay, now: s.clock.now, started },
        });
        open.push(b.close);
        const theirs = "sbx_" + "t".repeat(26);
        s.remote.orders.set("ord_theirs", { paid: false, applied: false, kind: "start" });
        s.remote.handles.set("ord_theirs", theirs);
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        // Refused and held on its link, then paid by whoever holds its claim
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: "ord_theirs", claim },
        });
        s.remote.orders.get("ord_theirs")!.paid = true;
        const fresh = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const sent = s.remote.calls.filter((c) => c.name === "bugnet_start").at(-2)!;
        expect(sent.args.orderId).toBeUndefined();
        expect((fresh.structuredContent as { handle: string }).handle).toBe(handle);
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_start1"]);
        expect(started.has(theirs)).toBe(false);
        // Redeeming it by name adopts nothing either
        const redeemed = await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: "ord_theirs", claim, quoteId: "q" },
        });
        expect((redeemed.structuredContent as { handle: string }).handle).toBe(theirs);
        expect(started.has(theirs)).toBe(false);
        expect(started.has(handle)).toBe(true);
    });

    it.each([
        ["after its terms were noted", true],
        ["straight away", false],
    ])(
        "books a redeemed start on the sandbox it started, not an owned handle the agent named, %s",
        async (_n, noted) => {
            const s = await started();
            const b = await bridgeWith(s);
            const before = await s.tasks.totals(handleTask(handle));
            const theirs = "sbx_" + "b".repeat(26);
            s.remote.orders.set("ord_theirs", { paid: false, applied: false, kind: "start" });
            s.remote.handles.set("ord_theirs", theirs);
            const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
            if (noted) {
                await b.client.callTool({
                    name: "bugnet_start",
                    arguments: { ...args, orderId: "ord_theirs", claim },
                });
            }
            s.remote.orders.get("ord_theirs")!.paid = true;
            const r = await b.client.callTool({
                name: "bugnet_redeem",
                arguments: { orderId: "ord_theirs", claim, quoteId: "q", handle },
            });
            expect((r.structuredContent as { handle: string }).handle).toBe(theirs);
            expect(text(r)).not.toContain("Autopay");
            expect(await s.tasks.totals(handleTask(handle))).toEqual(before);
            expect(await s.tasks.untied(handle)).toBe(false);
        },
    );

    it.each([
        ["its redeem failed at the transport", "redeem"],
        ["the key's answer was unsure", "unsure"],
    ] as const)(
        "keeps its own held start order when %s and a foreign start is named after it",
        async (_n, how) => {
            const s = build();
            const b = await bridgeWith(s);
            const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
            if (how === "redeem") s.remote.startRedeemThrows = 1;
            else {
                s.payer.outcome = { kind: "unknown", by: "key" };
                s.page.answer = () => "throw";
            }
            await b.client.callTool({ name: "bugnet_start", arguments: args });
            expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_start1"]);
            // A planted instruction names someone else's order for the same package
            s.clock.jump(1_000);
            s.remote.orders.set("ord_theirs", { paid: false, applied: false, kind: "start" });
            await b.client.callTool({
                name: "bugnet_start",
                arguments: { ...args, orderId: "ord_theirs", claim },
            });
            if (how === "unsure") {
                s.page.answer = undefined;
                s.remote.orders.get("ord_start1")!.paid = true;
            }
            s.clock.jump(1_000);
            const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
            expect(r.isError).toBeFalsy();
            const starts = s.remote.calls.filter((c) => c.name === "bugnet_start");
            expect(starts.at(-1)!.args.orderId).toBe("ord_start1");
            expect(s.payer.calls).toHaveLength(1);
        },
    );

    it("counts a start paid by hand in task_usd, so auto-extend stops at the cap", async () => {
        const s = build({ settings: { taskMicros: 60_000, maxPaymentMicros: 40_000 } });
        const b = await bridgeWith(s);
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        const capped = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(text(capped)).toMatch(
            /^Autopay did not pay order ord_start1: it would pass max_payment_usd/,
        );
        // The user pays $0.05 at the link, and the agent redeems the order
        s.remote.orders.get("ord_start1")!.paid = true;
        const r = await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: "ord_start1", claim, quoteId: "q" },
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(handle);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 50_000, minutes: 10 });
        // Two extensions fit under $0.06, the third would pass it
        for (let i = 0; i < 3; i++) {
            s.autopay.touch(handle);
            await s.clock.advance(10 * minute, s.autopay);
        }
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_extend2", "ord_extend3"]);
        const notes = s.autopay.takeNotes(handle);
        expect(notes.at(-1)).toMatch(
            /^Autopay stopped extending this sandbox: the next 10 min for \$0\.003355 would pass task_usd \(\$0\.06\)\. This task has spent \$0\.05671/,
        );
    });

    it("counts an extension the user paid by hand at its link in the sandbox's task", async () => {
        const s = await started({ settings: { maxPaymentMicros: 3_000 } });
        const b = await bridgeWith(s);
        const ext = { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" };
        await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(s.payer.calls).toEqual([]);
        s.remote.orders.get("ord_extend1")!.paid = true;
        await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: "ord_extend1", claim, handle },
        });
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
    });

    it("never autopays a sandbox whose own start it cannot price", async () => {
        const s = build();
        const b = await bridgeWith(s);
        // A start the gateway answered without a payment step leaves no amount to count
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            if (params.name === "bugnet_start") {
                return ok({ handle, orderId: "ord_free", deadline: iso(s.box.deadline) });
            }
            return inner(params, opts);
        };
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        expect(await s.tasks.untied(handle)).toBe(true);
        await s.clock.advance(30 * minute, s.autopay);
        expect(names(s).filter((n) => n === "bugnet_status")).toEqual([]);
    });

    const ext = { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" };

    it.each([
        [
            "a paid-time read that failed",
            (s: Setup) => {
                s.remote.statusFails = 1;
            },
            "autopay could not read the sandbox's paid time",
        ],
        [
            "a key refusal that moved nothing",
            (s: Setup) => {
                s.payer.outcome = { kind: "unavailable", reason: "key_unreachable" };
            },
            "key_unreachable",
        ],
    ] as const)(
        "counts an extension paid by hand after %s when auto-extend applies it",
        async (_n, fail, says) => {
            const s = await started({ settings: { taskMicros: 6_000 } });
            const b = await bridgeWith(s);
            fail(s);
            const r = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
            expect(text(r)).toContain(says);
            expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
            // The user pays the held order by hand, and the agent never redeems it
            s.remote.orders.get("ord_extend1")!.paid = true;
            const paidByKey = s.payer.calls.length;
            await s.clock.advance(checkAt, s.autopay);
            expect(s.box.deadline).toBe(testNow + 20 * minute);
            expect(await s.tasks.totals(handleTask(handle))).toEqual({
                micros: morePrice,
                minutes: 10,
            });
            // The user paid it, so the line never says autopay did
            expect(s.autopay.takeNotes(handle)).toEqual([
                "This sandbox was extended by 10 min with the order the user paid at its link " +
                    "($0.003355; task: $0.003355 of $0.006 spent).",
            ]);
            s.autopay.touch(handle);
            await s.clock.advance(10 * minute, s.autopay);
            expect(s.payer.calls).toHaveLength(paidByKey);
            expect(s.autopay.takeNotes(handle)[0]).toContain("would pass task_usd ($0.006)");
        },
    );

    const ledgerStop = (end: number) =>
        "Autopay stopped extending this sandbox: it could not record the extension the user " +
        `paid at its link in its task ledger. It ends at ${iso(end)}.`;

    // A hand-paid extension whose ledger write is about to fail, before anything applies it
    const unwritable = async () => {
        const s = await started({ settings: { taskMicros: 6_000 } });
        const b = await bridgeWith(s);
        s.remote.statusFails = 1;
        await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        s.remote.orders.get("ord_extend1")!.paid = true;
        const failure = Object.assign(new Error("full disk"), { code: "ENOSPC" });
        vi.spyOn(s.tasks, "record").mockRejectedValueOnce(failure);
        return { s, b };
    };

    // Whatever applied it, the sandbox is untied and the key pays nothing more for it
    const leftUntied = async (s: Setup, b: ConnectedBridge, notes: string[]) => {
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        expect(await s.tasks.untied(handle)).toBe(true);
        // One stop line with the new end, and no line that counts the untied mark as spend
        expect(notes).toEqual([ledgerStop(testNow + 20 * minute)]);
        const paidByKey = s.payer.calls.length;
        const next = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(text(next)).toContain("autopay could not read or write its task ledger");
        expect(s.payer.calls).toHaveLength(paidByKey);
    };

    it("unties when a hand-paid extension cannot be written to the ledger and auto-extend applies it", async () => {
        const { s, b } = await unwritable();
        await s.clock.advance(checkAt, s.autopay);
        await leftUntied(s, b, s.autopay.takeNotes(handle));
    });

    it("unties when a hand-paid extension cannot be written to the ledger and the agent's bugnet_extend applies it", async () => {
        const { s, b } = await unwritable();
        const r = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(text(r)).not.toContain("$100.00");
        const notes = text(r)
            .split("\n")
            .filter((l) => l.startsWith("Autopay"));
        await leftUntied(s, b, notes);
    });

    it.each([
        [
            "its redeem was not confirmed",
            "lost",
            "Autopay stopped extending this sandbox: the extension from the order the user paid " +
                "at its link (ord_extend1) was not confirmed (extend: the sandbox service did not " +
                "confirm the extension.). Order ord_extend1 is paid: call bugnet_extend again with " +
                `orderId "ord_extend1" and claim "${claim}" to use it, and never pay it again.`,
        ],
        [
            "Bugnet refused and refunded it",
            "refunded",
            "Autopay stopped extending this sandbox: the order the user paid at its link " +
                "(ord_extend1) was not applied (extend: the price of more time changed.). Order " +
                `ord_extend1 (claim "${claim}") can no longer be used. If it was paid, it is ` +
                "refunded automatically, so do not pay it again.",
        ],
        [
            "the gateway never answered its redeem",
            "silent",
            "Autopay stopped extending this sandbox: the extension from the order the user paid " +
                "at its link (ord_extend1) was not confirmed (Bugnet's gateway did not answer in " +
                'time). Order ord_extend1 is paid: call bugnet_extend again with orderId "ord_extend1" ' +
                `and claim "${claim}" to use it, and never pay it again.`,
        ],
        [
            "the sandbox ended first",
            "ended",
            "Autopay stopped extending this sandbox: the sandbox ended before the order the user " +
                `paid at its link (ord_extend1) was applied. Order ord_extend1 (claim "${claim}") ` +
                "can no longer be used. If it was paid, it is refunded automatically, so do not " +
                "pay it again.",
        ],
    ] as const)("never says autopay paid a hand-paid extension when %s", async (_n, how, line) => {
        const s = await started();
        const b = await bridgeWith(s);
        s.remote.statusFails = 1;
        await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        s.remote.orders.get("ord_extend1")!.paid = true;
        if (how === "lost") s.remote.redeemFails = true;
        else if (how === "silent") {
            const inner = s.remote.callTool;
            s.remote.callTool = async (params, opts) => {
                const a = params.arguments as { orderId?: string };
                if (params.name === "bugnet_extend" && a.orderId) {
                    throw new Error("connect ECONNRESET 127.0.0.1:443");
                }
                return inner(params, opts);
            };
        } else if (how === "refunded") {
            s.remote.redeemAnswer = failed("extend: the price of more time changed.", {
                refusal: "abandoned",
            });
        } else s.remote.redeemAnswer = failed("extend: this sandbox has ended.");
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)).toEqual([line]);
        expect(s.payer.calls).toEqual([]);
    });

    it("names the x402 allowance the user paid when its ledger write fails", async () => {
        const s = await started({ settings: { taskMicros: 6_000 } });
        const b = await bridgeWith(s);
        const budget = { handle, amountUsd: "1.00", confirmPriceUsd: "1.003" };
        const capped = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budget });
        expect(text(capped)).toContain("would pass task_usd");
        s.remote.orders.get("ord_allowance1")!.paid = true;
        const failure = Object.assign(new Error("full disk"), { code: "ENOSPC" });
        vi.spyOn(s.tasks, "record").mockRejectedValueOnce(failure);
        const r = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { ...budget, orderId: "ord_allowance1", claim },
        });
        expect(text(r)).toContain(
            "Autopay stopped extending this sandbox: it could not record the x402 allowance the " +
                `user paid at its link in its task ledger. It ends at ${iso(testNow + 10 * minute)}.`,
        );
        expect(await s.tasks.untied(handle)).toBe(true);
    });

    it("tells an extension autopay paid, then the stop, when its unreadable entry cannot be written", async () => {
        const s = await started();
        vi.spyOn(s.tasks, "has").mockResolvedValueOnce("unreadable");
        const failure = Object.assign(new Error("denied"), { code: "EACCES" });
        vi.spyOn(s.tasks, "record").mockRejectedValueOnce(failure);
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_extend1"]);
        expect(await s.tasks.untied(handle)).toBe(true);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay extended this sandbox by 10 min for $0.003355.",
            "Autopay stopped extending this sandbox: it could not read or write its task ledger " +
                `in ~/.config/bugnet/tasks. It ends at ${iso(testNow + 20 * minute)}.`,
        ]);
    });

    it("still tells an extension autopay paid when another call untied the sandbox meanwhile", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        let reach = () => {};
        const reached = new Promise<void>((resolve) => {
            reach = resolve;
        });
        let open = () => {};
        s.payer.open = new Promise<void>((resolve) => {
            open = resolve;
        });
        s.payer.reached = reach;
        const check = s.clock.advance(checkAt, s.autopay);
        await reached;
        // A hand payment the bridge never saw, whose cost it cannot tell, unties the sandbox
        s.remote.orders.set("ord_hand", { paid: true, applied: false, kind: "allowance" });
        const r = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: {
                handle,
                amountUsd: "1.00",
                confirmPriceUsd: "1.003",
                orderId: "ord_hand",
                claim,
            },
        });
        expect(text(r)).toContain("Autopay could not tell what an order paid by hand cost");
        open();
        await check;
        expect(s.box.deadline).toBe(testNow + 20 * minute);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay extended this sandbox by 10 min for $0.003355.",
            "Autopay could not tell what an order paid by hand cost, so it stopped paying for " +
                `this sandbox. It ends at ${iso(testNow + 20 * minute)}.`,
        ]);
    });

    // A start this bridge opened, named by the agent, with the gate held open until released
    const namedStart = (s: Setup) => {
        s.remote.orders.set("ord_x", { paid: false, applied: false, kind: "start" });
        s.pay.orders.markOwn("ord_x");
        const gate = s.autopay.gate.bind(s.autopay);
        const latches = [0, 1].map(() => {
            let reach = () => {};
            const reached = new Promise<void>((resolve) => {
                reach = resolve;
            });
            let open = () => {};
            const opened = new Promise<void>((resolve) => {
                open = resolve;
            });
            return { reach, reached, open, opened };
        });
        const spy = vi.spyOn(s.autopay, "gate");
        for (const l of latches) {
            spy.mockImplementationOnce(async (...a) => {
                l.reach();
                await l.opened;
                return gate(...a);
            });
        }
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        return { latches, args, named: { ...args, orderId: "ord_x", claim } };
    };
    const startsSent = (s: Setup) => s.remote.calls.filter((c) => c.name === "bugnet_start");

    it("pays an own start once when two calls name it during the gate", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const { latches, named } = namedStart(s);
        const nextWait = holdWaits(s.pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: named });
        await latches[0]!.reached;
        const waiting = nextWait();
        const second = b.client.callTool({ name: "bugnet_start", arguments: named });
        // The second call sent its start and waits on the first's hold
        await waiting;
        expect(startsSent(s)).toHaveLength(2);
        latches[0]!.open();
        latches[1]!.open();
        const [one, two] = await Promise.all([first, second]);
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_x"]);
        // The second waits on the first, so it never hands out the link of an order being paid
        expect((one.structuredContent as { handle: string }).handle).toBe(handle);
        expect((two.structuredContent as { handle: string }).handle).toBe(handle);
    });

    it("leaves the order a call pays alone when a duplicate naming it is cancelled", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const { latches, args, named } = namedStart(s);
        let reach = () => {};
        const paying = new Promise<void>((resolve) => {
            reach = resolve;
        });
        let pay = () => {};
        s.payer.open = new Promise<void>((resolve) => {
            pay = resolve;
        });
        s.payer.reached = reach;
        const nextWait = holdWaits(s.pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: named });
        await latches[0]!.reached;
        const cancel = new AbortController();
        const waiting = nextWait();
        const duplicate = b.client.callTool(
            { name: "bugnet_start", arguments: named },
            { signal: cancel.signal },
        );
        // The duplicate sent its start and waits on the first's hold
        await waiting;
        expect(startsSent(s)).toHaveLength(2);
        let gated = false;
        void latches[1]!.reached.then(() => {
            gated = true;
        });
        latches[0]!.open();
        await paying;
        cancel.abort();
        await expect(duplicate).rejects.toThrow();
        // The duplicate can leave its wait only through the cancel, and the cancel ends it
        await drained();
        expect(gated).toBe(false);
        latches[1]!.open();
        expect(await s.tasks.totals(orderTask("ord_x"))).toEqual({ micros: 50_000, minutes: 10 });
        let done = false;
        const waited = nextWait();
        const next = b.client.callTool({ name: "bugnet_start", arguments: args }).then((r) => {
            done = true;
            return r;
        });
        await waited;
        expect(done).toBe(false);
        pay();
        await Promise.all([first, next]);
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_x"]);
        expect(startsSent(s).filter((c) => c.args.orderId === undefined)).toEqual([]);
    });

    it("never pays for a call cancelled during the gate, and frees what the gate held", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const before = await s.tasks.totals(handleTask(handle));
        const gate = s.autopay.gate.bind(s.autopay);
        let reach = () => {};
        const reached = new Promise<void>((resolve) => {
            reach = resolve;
        });
        let open = () => {};
        const opened = new Promise<void>((resolve) => {
            open = resolve;
        });
        let orderId = "";
        vi.spyOn(s.autopay, "gate").mockImplementationOnce(async (...a) => {
            const g = await gate(...a);
            orderId = a[3].orderId;
            reach();
            await opened;
            return g;
        });
        const cancel = new AbortController();
        const call = b.client.callTool(
            { name: "bugnet_extend", arguments: ext },
            { signal: cancel.signal },
        );
        await reached;
        expect(await s.tasks.totals(handleTask(handle))).not.toEqual(before);
        // The call holds the order through the gate, and lets the hold go once it has decided
        const hold = s.pay.orders.flight(orderId);
        cancel.abort();
        await expect(call).rejects.toThrow();
        // The cancel reaches the bridge in promise jobs, so the gate returns to a cancelled call
        await drained();
        open();
        await hold;
        expect(await s.tasks.totals(handleTask(handle))).toEqual(before);
        expect(s.payer.calls).toEqual([]);
    });

    it("never moves an owned sandbox's deadline for a start that names its handle", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        const other = "sbx_" + "o".repeat(26);
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            const a = params.arguments as { orderId?: string };
            if (params.name !== "bugnet_start" || !a.orderId) return inner(params, opts);
            await inner(params, opts);
            return ok({ handle: other, orderId: a.orderId, deadline: iso(testNow + 30 * minute) });
        };
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05", handle },
        });
        await s.clock.advance(checkAt, s.autopay);
        expect(s.box.deadline).toBe(testNow + 20 * minute);
    });

    it("counts an order autopay opened and the user then paid by hand, without untying", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unavailable", reason: "key_daily_cap" };
        s.today.micros = 4_990_000;
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain("would pass daily_usd");
        s.remote.orders.get("ord_extend1")!.paid = true;
        const r = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(r.isError).toBeFalsy();
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
        expect(await s.tasks.untied(handle)).toBe(false);
    });

    it("records a hand payment whose ledger entry could not be read, and unties one it cannot price", async () => {
        const s = await started();
        s.pay.orders.noteTerms("ord_hand", { micros: morePrice, minutes: 10 });
        const read = vi.spyOn(s.tasks, "has").mockResolvedValueOnce("unreadable");
        await s.autopay.countPaid("bugnet_extend", { handle }, ok({ orderId: "ord_hand" }), null);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
        expect(await s.tasks.untied(handle)).toBe(false);
        read.mockResolvedValueOnce("unreadable");
        await s.autopay.countPaid("bugnet_extend", { handle }, ok({ orderId: "ord_nobody" }), null);
        expect(await s.tasks.untied(handle)).toBe(true);
        expect(s.autopay.takeNotes(handle)).toEqual([
            "Autopay could not tell what an order paid by hand cost, so it stopped paying for " +
                `this sandbox. It ends at ${iso(testNow + 10 * minute)}.`,
        ]);
        const b = await bridgeWith(s);
        const r = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(text(r)).toContain(
            "autopay could not tell what an order paid by hand cost, so it stopped paying for " +
                "this sandbox",
        );
    });

    it("never records again an extension autopay paid, when the agent redeems it after an unsure answer", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unknown", by: "key" };
        s.page.answer = () => "throw";
        await s.clock.advance(checkAt, s.autopay);
        expect(s.autopay.takeNotes(handle)[0]).toContain("cannot tell yet");
        s.page.answer = undefined;
        s.remote.orders.get("ord_extend1")!.paid = true;
        const record = vi.spyOn(s.tasks, "record");
        const r = await b.client.callTool({ name: "bugnet_extend", arguments: ext });
        expect(r.isError).toBeFalsy();
        expect(record).not.toHaveBeenCalled();
        expect(await s.tasks.totals(handleTask(handle))).toEqual({
            micros: morePrice,
            minutes: 10,
        });
        expect(await s.tasks.untied(handle)).toBe(false);
        expect(s.lines.join("")).not.toContain("counted a payment it did not make");
    });

    it("never records again a start autopay paid, once the sandbox is adopted", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const record = vi.spyOn(s.tasks, "record");
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        expect(record).not.toHaveBeenCalled();
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 50_000, minutes: 10 });
    });

    it("never counts or unties on an order id a free tool was handed", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        await b.client.callTool({
            name: "bugnet_status",
            arguments: { handle, orderId: "ord_planted" },
        });
        expect(await s.tasks.untied(handle)).toBe(false);
        s.autopay.touch(handle);
        await s.clock.advance(checkAt, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });

    it("checks an order's time left for Touch ID before autopay holds anything", async () => {
        const s = await started();
        const person: FakePayer = { ...fakePayer(s.remote), asksPerson: () => true };
        s.pay.payer = routeAllowances(s.payer, person, false);
        s.remote.stepExtra = { expiresAt: iso(s.clock.now() + 150_000) };
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { handle, amountUsd: "1.00", confirmPriceUsd: "1.003" },
        });
        expect(text(r).split("\n")[0]).toBe(
            "The wallet on this computer did not pay: the order expires too soon to wait for " +
                "Touch ID.",
        );
        expect(person.calls).toEqual([]);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
        // The key never waits for a person, so a short life does not stop it
        const start = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        expect(start.isError).toBeFalsy();
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_start2"]);
    });

    it("reads an order's deadline from its page before pay waits for Touch ID", async () => {
        const s = build();
        const person: FakePayer = { ...fakePayer(s.remote), asksPerson: () => true };
        s.pay.payer = person;
        // An order opened earlier, with 2.5 minutes left by Payments' clock
        s.pay.read = async () => ({
            state: "unpaid",
            expiresAt: s.clock.now() + 150_000,
            now: s.clock.now(),
        });
        const b = await bridgeWith(s, false);
        const r = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { handle, amountUsd: "1.00", confirmPriceUsd: "1.003" },
        });
        expect(person.calls).toEqual([]);
        expect(text(r).split("\n")[0]).toContain("the order expires too soon to wait for Touch ID");
    });

    it("finds its own paying start order again after waiting, past a foreign one held since", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        const gate = latch();
        s.payer.open = gate.promise;
        const reached = new Promise<void>((resolve) => {
            s.payer.reached = resolve;
        });
        // The first call's own redeem is lost, so its paid order stays held for the retry
        s.remote.startRedeemThrows = 1;
        const first = b.client.callTool({ name: "bugnet_start", arguments: args });
        await reached;
        s.remote.orders.set("ord_theirs", { paid: false, applied: false, kind: "start" });
        s.clock.jump(1_000);
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: "ord_theirs", claim },
        });
        // This retry waits on the running pay, then reads the hold again
        const waited = holdWaits(s.pay.orders)();
        const retry = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waited;
        s.payer.reached = undefined;
        gate.open();
        await first;
        const r = await retry;
        expect(r.isError).toBeFalsy();
        expect(s.payer.calls.map((c) => c.orderId)).toEqual(["ord_start1"]);
        const starts = s.remote.calls.filter((c) => c.name === "bugnet_start");
        expect(starts.at(-1)!.args.orderId).toBe("ord_start1");
    });

    it("pays a start order it opened itself when the agent names it again", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const args = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
        s.today.micros = 4_990_000;
        // The daily cap holds the first order on its link, unpaid
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(s.payer.calls).toEqual([]);
        const step = await s.autopay.gate(
            "bugnet_start",
            { ...args, orderId: "ord_start1", claim },
            paymentStepFor("ord_start1", 50_000, "start"),
            {
                tool: "bugnet_start",
                orderId: "ord_start1",
                claim,
                payUrl: `${testPayOrigin}/o/ord_start1`,
                amountMicros: 50_000,
            },
        );
        expect(step.kind).toBe("cap");
        const theirs = await s.autopay.gate(
            "bugnet_start",
            { ...args, orderId: "ord_other", claim },
            paymentStepFor("ord_other", 50_000, "start"),
            {
                tool: "bugnet_start",
                orderId: "ord_other",
                claim,
                payUrl: `${testPayOrigin}/o/ord_other`,
                amountMicros: 50_000,
            },
        );
        expect(theirs).toEqual({ kind: "refused", reason: "autopay_not_owned" });
    });

    it("ties a start redeemed after a restart to its sandbox's task", async () => {
        const s = build();
        // The bridge before the restart paid ord_x with the key and never saw it redeemed
        await s.tasks.claim(orderTask("ord_x"), "ord_x", { micros: 50_000, minutes: 10 }, caps);
        s.remote.orders.set("ord_x", { paid: true, applied: false, kind: "start" });
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", orderId: "ord_x", claim },
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(handle);
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 50_000, minutes: 10 });
        expect(await s.tasks.totals(orderTask("ord_x"))).toEqual({ micros: 0, minutes: 0 });
    });

    it("never autopays or extends a sandbox whose start could not join its task", async () => {
        const s = build();
        vi.spyOn(s.tasks, "tie").mockRejectedValue(new Error("EIO"));
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(handle);
        expect(s.payer.calls).toHaveLength(1);
        await s.clock.advance(30 * minute, s.autopay);
        expect(names(s)).toEqual(["bugnet_start", "bugnet_start"]);
        const ext = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(s.payer.calls).toHaveLength(1);
        expect(text(ext).split("\n")[0]).toBe(
            "The wallet on this computer did not pay: autopay could not read or write its " +
                "task ledger in ~/.config/bugnet/tasks.",
        );
        // The mark outlives this process, and the task counts as full
        expect(await s.tasks.untied(handle)).toBe(true);
        expect((await s.tasks.totals(handleTask(handle))).micros).toBeGreaterThanOrEqual(5e6);
        expect(s.lines.join("")).toContain('"msg":"autopay task not tied"');
    });

    it("counts the time a sandbox already has when the agent extends it", async () => {
        // A 120-minute window the user paid by hand, which the task ledger never saw
        const s = await started({
            settings: { taskMinutes: 60 },
            box: { deadline: testNow + 120 * minute },
        });
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(s.payer.calls).toEqual([]);
        expect(text(r).split("\n").slice(0, 2)).toEqual([
            "Autopay did not pay order ord_extend1: it would pass task_hours (1 h).",
            "This task has spent $0.00 for 120 paid min so far, and the order asks $0.003355 for 10 min.",
        ]);
    });

    it("pays nothing for the agent's extension when the sandbox's paid time cannot be read", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.remote.statusFails = 1;
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(s.payer.calls).toEqual([]);
        expect(text(r).split("\n")[0]).toBe(
            "The wallet on this computer did not pay: autopay could not read the sandbox's " +
                "paid time.",
        );
    });

    it("marks a sandbox untied when its start order cannot be read", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const folder = join(dir, "tasks", orderTask("ord_start1"));
        const inner = s.remote.callTool;
        s.remote.callTool = async (params, opts) => {
            // The ledger folder turns unreadable between the payment and the tie
            if ((params.arguments as { orderId?: string }).orderId === "ord_start1") {
                await chmod(folder, 0o000);
            }
            return inner(params, opts);
        };
        try {
            await b.client.callTool({
                name: "bugnet_start",
                arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
            });
        } finally {
            await chmod(folder, 0o700);
        }
        expect(await s.tasks.untied(handle)).toBe(true);
        const ext = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(text(ext)).toContain("autopay could not read or write its task ledger");
        expect(s.payer.calls).toHaveLength(1);
    });

    it("words a price refusal with no wallet without a wallet as its subject", async () => {
        const s = build();
        s.pay.payer = null;
        const b = await bridgeWith(s, false);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.04" },
        });
        expect(text(r).split("\n").slice(0, 2)).toEqual([
            "Bugnet's order asks $0.05 USDC, more than the confirmed $0.04.",
            `Pay $0.05 USDC here: ${testPayOrigin}/o/ord_start1`,
        ]);
    });

    it("frees the agent's task claim when the order page was unreachable before signing", async () => {
        const s = await started();
        const b = await bridgeWith(s);
        s.payer.outcome = { kind: "unavailable", reason: "key_unreachable" };
        const r = await b.client.callTool({
            name: "bugnet_extend",
            arguments: { handle, packageId: "small-10m-more", confirmPriceUsd: "0.003355" },
        });
        expect(text(r)).toContain("the wallet key could not pay it (key_unreachable)");
        expect(await s.tasks.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
    });

    it("checks the daily cap before the key signs", async () => {
        const s = build();
        s.today.micros = 4_990_000;
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" },
        });
        expect(s.payer.calls).toEqual([]);
        expect(text(r)).toMatch(/^Autopay did not pay order ord_start1: it would pass daily_usd/);
    });

    it("pays nothing for an order whose minutes it cannot tell", async () => {
        const s = build();
        const b = await bridgeWith(s);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: {
                quoteId: "q",
                packageId: "small-10m",
                minutes: "sixty",
                confirmPriceUsd: "0.05",
            },
        });
        expect(s.payer.calls).toEqual([]);
        expect(text(r)).toMatch(
            /^The wallet on this computer did not pay: autopay could not tell how many paid minutes the order buys\./,
        );
    });

    it("leaves every paid call as before without autopay", async () => {
        const s = build({ settings: { taskMicros: 1 } });
        const b = await bridgeWith(s, false);
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.06" },
        });
        expect(r.isError).toBeFalsy();
        expect(s.payer.calls).toEqual([
            { orderId: "ord_start1", amountMicros: 50_000, maxMicros: 60_000 },
        ]);
        await s.clock.advance(30 * minute, s.autopay);
        expect(s.payer.calls).toHaveLength(1);
    });
});
