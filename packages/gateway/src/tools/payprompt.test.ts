import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import {
    PlacementState,
    X402ServiceState,
    type EnableX402Request,
    type ExtendPlacementRequest,
} from "../gen/bugnet/router/v1/router_pb.ts";
import { urlPromptClient } from "../request.ts";
import { startHttp } from "../server.ts";
import {
    callTool,
    fakeRouter,
    otherPayTo,
    packageOption,
    placement,
    recordingLog,
    routerError,
    sellerFetch,
    testChatLine,
    testChatUrl,
    testConfig,
    testDeps,
    testHandle,
    testNow,
    testPayTo,
    testPayments,
    testTtsUrl,
    testX402Index,
    x402Info,
    type TestPayments,
} from "../testing/harness.ts";
import { serviceId, type X402Method } from "../x402/lines.ts";
import type { AwaitingPayment, OrderRequest, OrderResult, RefusedOrder } from "../payments/port.ts";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { Code, ConnectError } from "@connectrpc/connect";
import { toolCallSignal, withToolCall } from "../request.ts";
import type { Deps } from "./common.ts";
import { handleHash } from "./common.ts";
import { redeemWithPrompt } from "./redeem.ts";
import {
    decideMs,
    holdSettling,
    lookMs,
    orderLife,
    payLookMs,
    promptMessage,
    promptWait,
    waitWithPrompt,
    watchOrder,
} from "./payprompt.ts";

const claudeCode = "claude-code/2.1.326 (cli)";

describe("urlPromptClient", () => {
    it("holds only for Claude Code on protocol 2025-11-25 or later", () => {
        expect(urlPromptClient(claudeCode, "2025-11-25")).toBe(true);
        expect(urlPromptClient(claudeCode, "2025-06-18")).toBe(false);
        expect(urlPromptClient(claudeCode, undefined)).toBe(false);
        expect(urlPromptClient("node", "2025-11-25")).toBe(false);
        expect(urlPromptClient(undefined, "2025-11-25")).toBe(false);
    });
});

interface Run {
    client: Client;
    payments: TestPayments;
    asked: { url: string; message: string; elicitationId: string }[];
    closed: string[];
    extends: ExtendPlacementRequest[];
    enables: EnableX402Request[];
    // Answers each prompt, paying its order or not
    onPrompt: (payments: TestPayments, id: string) => void;
    // Answers an order call in place of the dev ledger, which answers when this gives nothing
    answer?: (req: OrderRequest) => OrderResult | undefined | Promise<OrderResult | undefined>;
    // The gateway's clock, which the dev ledger shares
    clock: { now: number };
    // False answers as Payments f88af40, whose payment steps name no expiry
    expiry: boolean;
    // False answers as Payments f88af40, whose refusals name no order kind
    kinds: boolean;
    deps: Deps;
    // Every log line the gateway wrote
    lines: string[];
}

const servers: Server[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

const more = packageOption("more-10m", 40_000n);

// The gateway on a local port with x402 on, called as Claude Code or as another client
async function run(
    userAgent: string,
    onPrompt: (payments: TestPayments, id: string) => void,
    toml = "",
): Promise<Run> {
    const clock = { now: testNow };
    const rec = recordingLog();
    const hooks: { answer?: Run["answer"]; expiry: boolean; kinds: boolean } = {
        expiry: true,
        kinds: true,
    };
    const ledger = async (req: OrderRequest): Promise<OrderResult> => {
        const a = await payments.dev.order(req);
        if (!hooks.kinds && a.status === "refused") {
            const plain: Partial<RefusedOrder> = { ...a };
            delete plain.kind;
            return plain as RefusedOrder;
        }
        if (hooks.expiry || a.status !== "payment_required") return a;
        const plain: Partial<AwaitingPayment> = { ...a };
        delete plain.expiresAt;
        return plain as AwaitingPayment;
    };
    const payments: TestPayments = testPayments(
        async (req) => (await hooks.answer?.(req)) ?? ledger(req),
        { requirePayment: true, now: () => clock.now },
    );
    const extended: ExtendPlacementRequest[] = [];
    const enables: EnableX402Request[] = [];
    const deps = testDeps({
        config: testConfig(
            'listen_addr = "127.0.0.1:0"\npublic_url = "http://127.0.0.1"\n[x402]\nenabled = true\n' +
                toml,
        ),
        router: fakeRouter({
            estimate: () => ({ options: [packageOption("small-10m", 50_000n)] }),
            createPlacement: () => ({
                handle: testHandle,
                placement: placement(PlacementState.PLACING),
            }),
            getPlacement: () => ({ placement: placement(PlacementState.READY) }),
            checkExtendPlacement: () => ({ placement: placement(), package: more }),
            listExtensions: () => ({ options: [more] }),
            extendPlacement: (req) => {
                extended.push(req);
                return {
                    placement: placement(PlacementState.READY, {
                        deadline: timestampFromMs(testNow + 20 * 60_000),
                    }),
                };
            },
            checkX402: () => ({}),
            enableX402: (req) => {
                // As the router client's interceptor cancels every call of an aborted tool call
                if (toolCallSignal()?.aborted) throw new ConnectError("aborted", Code.Canceled);
                enables.push(req);
                return {
                    services: req.add.map((s) =>
                        x402Info(
                            serviceId(s.method as X402Method, s.host, s.prefix),
                            X402ServiceState.ACTIVE,
                        ),
                    ),
                };
            },
        }),
        payments,
        log: rec.log,
        now: () => clock.now,
        // Each look moves the clock on, so the wait for a payment that never lands ends
        sleep: async (ms) => {
            clock.now += ms;
            await new Promise((r) => setImmediate(r));
        },
        x402Fetch: sellerFetch({
            [testChatUrl]: { payTo: testPayTo, amountMicros: 10_000 },
            [testTtsUrl]: { payTo: otherPayTo, amountMicros: 20_000 },
        }),
        x402Index: testX402Index(),
    });
    const http = await startHttp(deps);
    servers.push(http);
    const port = (http.address() as AddressInfo).port;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        fetch: (url, init) => {
            const headers = new Headers(init?.headers);
            headers.set("user-agent", userAgent);
            return fetch(url, { ...init, headers });
        },
    });
    const client = new Client(
        { name: "test", version: "0" },
        { capabilities: { elicitation: { url: {} } } },
    );
    const r: Run = {
        client,
        payments,
        deps,
        lines: rec.lines,
        asked: [],
        closed: [],
        extends: extended,
        enables,
        onPrompt,
        clock,
        set answer(f) {
            hooks.answer = f;
        },
        get answer() {
            return hooks.answer;
        },
        set expiry(on) {
            hooks.expiry = on;
        },
        get expiry() {
            return hooks.expiry;
        },
        set kinds(on) {
            hooks.kinds = on;
        },
        get kinds() {
            return hooks.kinds;
        },
    };
    client.setRequestHandler("elicitation/create", async (req) => {
        const p = req.params as { url: string; message: string; elicitationId: string };
        r.asked.push({ url: p.url, message: p.message, elicitationId: p.elicitationId });
        r.onPrompt(payments, p.url.split("/o/")[1] ?? "");
        return { action: "accept" };
    });
    client.setNotificationHandler("notifications/elicitation/complete", (n) => {
        r.closed.push((n.params as { elicitationId: string }).elicitationId);
    });
    await client.connect(transport);
    return r;
}

const pay = (payments: TestPayments, id: string) => void payments.dev.pay(id);

async function start(r: Run) {
    const q = await callTool<{ quoteId: string }>(r.client, "bugnet_quote", { workload: "script" });
    const res = await callTool<Record<string, unknown>>(r.client, "bugnet_start", {
        quoteId: q.structured.quoteId,
        packageId: "small-10m",
        confirmPriceUsd: "0.05",
    });
    return { ...res, quoteId: q.structured.quoteId };
}

const extend = (r: Run) =>
    callTool<Record<string, unknown>>(r.client, "bugnet_extend", {
        handle: testHandle,
        packageId: "more-10m",
        confirmPriceUsd: "0.04",
    });

const fund = (r: Run, more: Record<string, unknown> = {}, toolUseId?: string) =>
    callTool<Record<string, unknown>>(
        r.client,
        "bugnet_x402_budget",
        {
            handle: testHandle,
            amountUsd: "1.00",
            confirmPriceUsd: "1.003",
            services: [testChatLine],
            ...more,
        },
        toolUseId ? { toolUseId } : {},
    );

// The claim the gateway looked at the order with, which the agent never saw on the prompt path
const lookClaim = (r: Run): string =>
    (r.payments.orders.find((o) => o.claim !== undefined)?.claim as string) ?? "";

// A prompt's whole wait on a start or extend order, which outlives it, on the test clock
const fullWait = 5 * 60_000;

// Answers Payments' settling for claim looks from the given time, then pays after that many
function settleAfter(r: Run, from: number, looks = Infinity): void {
    let left = looks;
    r.answer = (req) => {
        if (r.clock.now < from || req.claim === undefined) return undefined;
        if (left-- > 0) return { status: "refused", orderId: req.orderId, reason: "settling" };
        r.payments.dev.pay(req.orderId);
        return undefined;
    };
}

const ordersOf = (p: TestPayments, kind: string) =>
    p.orders.filter((o) => "kind" in o && o.kind === kind);

// The order a prompt names, read from its pay link
const orderOf = (r: Run, n = 0) => r.asked[n]?.url.split("/o/")[1] ?? "";

// Each prompt has its own id, named after its order
const promptOf = (id: string) =>
    expect.stringMatching(new RegExp(`^bugnet-pay-${id}-[0-9a-f]{8}$`));

const again = (tool: string) => `Calling ${tool} again opens a second order.`;

const reply = "Reply to the user now, as text, with exactly this line:";

const expired = (id: string, tool: string) =>
    `payment refused: order_expired. Order ${id} can no longer be paid. Start a new order ` +
    `with ${tool} and no orderId, once the user agrees to its price.`;

// The guide's ask and pay line, then its redeem step and the closed prompt's status after it
const closedGuide = (id: string, price: string, redeem: string) =>
    `${reply}\nPay ${price} USDC here: http://127.0.0.1:8787/o/${id}\nThen, in the same turn, ` +
    `${redeem}\nThe pay prompt closed before order ${id} was paid.`;

describe("bugnet_start in Claude Code", () => {
    it("shows the pay link as a prompt, closes it once paid and starts the sandbox", async () => {
        const r = await run(claudeCode, pay);
        const res = await start(r);
        const id = orderOf(r);
        expect(r.asked).toEqual([
            {
                url: `http://127.0.0.1:8787/o/${id}`,
                message: "Pay $0.05 USDC to start your Bugnet sandbox",
                elicitationId: promptOf(id),
            },
        ]);
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(false);
        expect(res.structured).toEqual(expect.objectContaining({ handle: testHandle }));
        expect(ordersOf(r.payments, "start")).toHaveLength(1);
    });

    it("closes the prompt and gives the agent the pay line when the wait runs out unpaid", async () => {
        const r = await run(claudeCode, () => {});
        const res = await start(r);
        const id = orderOf(r);
        const claim = res.structured.claim as string;
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        const guide = closedGuide(
            id,
            "$0.05",
            `call bugnet_redeem with orderId and claim (orderId "${id}", claim "${claim}", ` +
                `quoteId "${res.quoteId}"). It waits for the payment. ${again("bugnet_start")}`,
        );
        expect(res.structured.message).toBe(guide);
        expect(res.text.endsWith(`\n${guide}`)).toBe(true);
        expect(res.text).not.toMatch(/has its pay link from a prompt/);
        expect(ordersOf(r.payments, "start")).toHaveLength(1);
    });

    it("gives any other client the payment step at once, with no prompt", async () => {
        const r = await run("node", pay);
        const res = await start(r);
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(
            /\nPay \$0\.05 USDC here: http:\/\/127\.0\.0\.1:8787\/o\/\S+\nThen, in the same turn, /,
        );
    });
});

describe("bugnet_extend in Claude Code", () => {
    it("shows the pay link as a prompt, closes it once paid and extends the sandbox", async () => {
        const r = await run(claudeCode, pay);
        const res = await extend(r);
        const id = orderOf(r);
        expect(r.asked).toEqual([
            {
                url: `http://127.0.0.1:8787/o/${id}`,
                message: "Pay $0.04 USDC to add time to your Bugnet sandbox",
                elicitationId: promptOf(id),
            },
        ]);
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(false);
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, deadline: "2026-11-05T12:20:00.000Z" }),
        );
        expect(r.extends).toHaveLength(1);
        expect(ordersOf(r.payments, "extend")).toHaveLength(1);
    });

    it("closes the prompt and gives the agent the pay line when the wait runs out unpaid", async () => {
        const r = await run(claudeCode, () => {});
        const res = await extend(r);
        const id = orderOf(r);
        const claim = res.structured.claim as string;
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        expect(res.structured.message).toBe(
            closedGuide(
                id,
                "$0.04",
                `call bugnet_redeem with orderId and claim (orderId "${id}", claim "${claim}" ` +
                    `and this sandbox's handle). It waits for the payment. ${again("bugnet_extend")}`,
            ),
        );
        expect(r.extends).toEqual([]);
    });

    it("gives any other client the payment step at once, with no prompt", async () => {
        const r = await run("node", pay);
        const res = await extend(r);
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/\nPay \$0\.04 USDC here: /);
        expect(r.extends).toEqual([]);
    });
});

describe("bugnet_x402_budget in Claude Code", () => {
    it("shows the pay link as a prompt, closes it once paid and enables the service", async () => {
        const r = await run(claudeCode, pay);
        const res = await fund(r);
        const id = orderOf(r);
        expect(r.asked).toEqual([
            {
                url: `http://127.0.0.1:8787/o/${id}`,
                message: "Pay $1.003 USDC to fund x402 calls in your Bugnet sandbox",
                elicitationId: promptOf(id),
            },
        ]);
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(false);
        expect(res.structured).toEqual(expect.objectContaining({ orderId: id }));
        expect(r.enables.map((e) => e.add.map((s) => s.host))).toEqual([["agent402.tools"]]);
        expect(ordersOf(r.payments, "allowance")).toHaveLength(1);
    });

    it("closes the prompt and gives the agent the pay line when the wait runs out unpaid", async () => {
        const r = await run(claudeCode, () => {});
        const res = await fund(r);
        const id = orderOf(r);
        const claim = res.structured.claim as string;
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        expect(res.structured.message).toBe(
            closedGuide(
                id,
                "$1.003",
                `call bugnet_redeem with orderId and claim (orderId "${id}", claim "${claim}" ` +
                    "and this sandbox's handle). It waits for the payment. " +
                    again("bugnet_x402_budget"),
            ),
        );
        expect(r.enables).toEqual([]);
        // The allowance order lives 5 minutes, so the prompt closes a minute before it lapses
        expect(r.clock.now - testNow).toBeLessThanOrEqual(4 * 60_000 + payLookMs);
    });

    it("finishes an unpaid allowance order retried by its claim through the prompt", async () => {
        // A shorter pay_wait leaves the order two minutes of life for the retry's prompt
        const r = await run(claudeCode, () => {}, '[limits]\npay_wait = "3m"\n');
        const first = await fund(r);
        r.onPrompt = pay;
        const res = await fund(r, {
            orderId: first.structured.orderId,
            claim: first.structured.claim,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.asked[1]?.message).toBe(
            "Pay $1.003 USDC to fund x402 calls in your Bugnet sandbox",
        );
        expect(res.isError).toBe(false);
        expect(r.enables).toHaveLength(1);
        expect(ordersOf(r.payments, "allowance")).toHaveLength(1);
    });

    it("gives any other client the payment step at once, with no prompt", async () => {
        const r = await run("node", pay);
        const res = await fund(r);
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/\nPay \$1\.003 USDC here: /);
        expect(r.enables).toEqual([]);
    });
});

describe("a payment that is still confirming as the prompt closes", () => {
    it("keeps looking and finishes the order in the same call once it is paid", async () => {
        const r = await run(claudeCode, () => {});
        settleAfter(r, testNow + fullWait, 2);
        const res = await extend(r);
        expect(res.isError).toBe(false);
        expect(r.extends).toHaveLength(1);
    });

    it("names the claim when the payment is still confirming at the end of the call", async () => {
        const r = await run(claudeCode, () => {});
        settleAfter(r, testNow + fullWait);
        const res = await extend(r);
        const id = orderOf(r);
        const claim = lookClaim(r);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(
            `redeem: the payment for order ${id} is still confirming. Call bugnet_redeem with ` +
                `the handle, orderId "${id}" and claim "${claim}", and do not pay again.`,
        );
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, claim, refusal: "settling" }),
        );
        expect(r.extends).toEqual([]);
    });

    it("never calls it a payment when the order's age is unknown", async () => {
        const r = await run(claudeCode, () => {});
        r.expiry = false;
        r.kinds = false;
        const first = await start(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        settleAfter(r, testNow + 2 * fullWait);
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            quoteId: first.quoteId,
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with orderId "${id}", claim "${claim}" and quoteId "${first.quoteId}" in a ` +
                "minute: it finishes the order if a payment landed, or answers that the order " +
                "expired unpaid. Do not pay this order again until bugnet_redeem answers.",
        );
        expect(res.text).not.toMatch(/still confirming/);
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, claim, refusal: "settling" }),
        );
    });

    it("calls it a payment when Payments' expiry shows the order was still open", async () => {
        const r = await run(claudeCode, () => {});
        const first = await start(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        settleAfter(r, testNow + 2 * fullWait);
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            quoteId: first.quoteId,
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain(
            `redeem: the payment for order ${id} is still confirming. Call bugnet_redeem with ` +
                `orderId "${id}", claim "${claim}" and quoteId "${first.quoteId}", and do not ` +
                "pay again.",
        );
    });

    it("names the claim when Payments cannot be reached after the prompt", async () => {
        const r = await run(claudeCode, () => {});
        r.answer = (req) => {
            if (r.clock.now >= testNow + fullWait && req.claim !== undefined) {
                throw new Error("down");
            }
            return undefined;
        };
        const res = await extend(r);
        const id = orderOf(r);
        const claim = lookClaim(r);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(
            `redeem: Bugnet could not check order ${id} right now. Call bugnet_redeem with the ` +
                `handle, orderId "${id}" and claim "${claim}" in a minute, and do not pay again.`,
        );
        expect(res.structured).toEqual(expect.objectContaining({ orderId: id, claim }));
    });
});

describe("a prompt for an order near the end of its life, with no expiry from Payments", () => {
    it("says an allowance order expired and names the tool that makes a new one", async () => {
        const r = await run(claudeCode, () => {});
        r.expiry = false;
        r.kinds = false;
        const first = await fund(r);
        const id = orderOf(r);
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.closed).toHaveLength(2);
        expect(res.isError).toBe(true);
        expect(res.text).toBe(
            `payment refused: order_expired. Order ${id} can no longer be paid. Start a new ` +
                "order with bugnet_x402_budget and no orderId, once the user agrees to its price.",
        );
    });
});

describe("a create replayed under the same tool call id", () => {
    const key = "toolu_01ReplayReplayReplay";

    it("ends the second prompt a minute before the order's own expiry", async () => {
        const r = await run(claudeCode, () => {}, '[limits]\npay_wait = "3m"\n');
        // Past its expiry Payments answers settling while a pay page's deposit is undecided
        r.answer = (req) =>
            r.clock.now >= testNow + 5 * 60_000 && req.claim !== undefined
                ? { status: "refused", orderId: req.orderId, reason: "settling" }
                : undefined;
        const first = await fund(r, {}, key);
        const second = await fund(r, {}, key);
        const id = orderOf(r);
        expect(orderOf(r, 1)).toBe(id);
        expect(r.closed).toEqual(r.asked.map((a) => a.elicitationId));
        expect(r.clock.now - testNow).toBeLessThanOrEqual(4 * 60_000 + payLookMs);
        expect(second.structured.message).toBe(
            closedGuide(
                id,
                "$1.003",
                `call bugnet_redeem with orderId and claim (orderId "${id}", claim ` +
                    `"${first.structured.claim as string}" and this sandbox's handle). It ` +
                    `waits for the payment. ${again("bugnet_x402_budget")}`,
            ),
        );
        expect(second.text).not.toMatch(/still confirming/);
    });

    it("watches an order with a minute or less to live, with no prompt, until it lapses", async () => {
        const r = await run(claudeCode, () => {});
        await fund(r, {}, key);
        const id = orderOf(r);
        const second = await fund(r, {}, key);
        expect(r.asked).toHaveLength(1);
        expect(second.isError).toBe(true);
        expect(second.text).toBe(expired(id, "bugnet_x402_budget"));
    });

    it("on Payments with no expiry, never calls settling after the prompt a payment", async () => {
        const r = await run(claudeCode, () => {}, '[limits]\npay_wait = "3m"\n');
        r.expiry = false;
        r.kinds = false;
        settleAfter(r, testNow + 5 * 60_000);
        const first = await fund(r, {}, key);
        const second = await fund(r, {}, key);
        const id = orderOf(r);
        expect(r.asked).toHaveLength(2);
        expect(second.text).toContain(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with the handle, orderId "${id}" and claim "${first.structured.claim as string}" ` +
                "in a minute",
        );
        expect(second.text).not.toMatch(/still confirming/);
    });
});

describe("a redeem in an order's last minute", () => {
    const deadline = testNow + 5 * 60_000;

    // Past its expiry Payments answers settling while an opened pay page's deposit is undecided
    function decideAt(r: Run, at: number): void {
        r.answer = (req) =>
            r.clock.now >= deadline && r.clock.now < at && req.claim !== undefined
                ? { status: "refused", orderId: req.orderId, reason: "settling" }
                : undefined;
    }

    it.each([
        ["names it", true],
        ["names none", false],
    ])(
        "ends on the allowance's own tool and never a payment, when Payments %s",
        async (_n, expiry) => {
            const r = await run(claudeCode, () => {});
            // Off answers as Payments f88af40, with no expiry and no kind
            r.expiry = expiry;
            r.kinds = expiry;
            decideAt(r, deadline + 80_000);
            const first = await fund(r);
            const id = orderOf(r);
            const texts = [first.text];
            let last = first;
            for (let i = 0; i < 40 && r.clock.now < testNow + 9 * 60_000; i++) {
                // The agent writes the pay line and calls again
                r.clock.now += 8_000;
                last = await callTool(r.client, "bugnet_redeem", {
                    orderId: id,
                    claim: first.structured.claim,
                    handle: testHandle,
                });
                texts.push(last.text);
                if (!last.text.includes("It waits for the payment")) break;
            }
            for (const t of texts) expect(t).not.toMatch(/still confirming/);
            expect(last.text).toBe(expired(id, "bugnet_x402_budget"));
            expect(r.enables).toEqual([]);
        },
    );

    it("finishes a payment that lands while the order is watched", async () => {
        const r = await run(claudeCode, () => {});
        const first = await fund(r);
        const id = orderOf(r);
        r.answer = (req) => {
            if (r.clock.now >= testNow + 4 * 60_000 + 30_000) r.payments.dev.pay(req.orderId ?? "");
            return undefined;
        };
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(r.asked).toHaveLength(1);
        expect(res.isError).toBe(false);
        expect(r.enables).toHaveLength(1);
    });

    it("says it cannot tell yet when Payments has not decided well after the expiry", async () => {
        const r = await run(claudeCode, () => {});
        decideAt(r, Infinity);
        const first = await fund(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            handle: testHandle,
        });
        expect(res.text).toBe(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with the handle, orderId "${id}" and claim "${claim}" in a minute: it finishes ` +
                "the order if a payment landed, or answers that the order expired unpaid. Do " +
                "not pay this order again until bugnet_redeem answers.",
        );
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, claim, refusal: "settling" }),
        );
        // The watch holds no longer than Payments' decision window past the expiry
        expect(r.clock.now - testNow).toBeLessThanOrEqual(
            5 * 60_000 + decideMs + payLookMs + lookMs,
        );
    });

    it("shows the pay line only until the expiry, then a note that names the order", async () => {
        const r = await run(claudeCode, () => {});
        decideAt(r, deadline + 30_000);
        const first = await fund(r);
        const id = orderOf(r);
        const notes: { at: number; message: string }[] = [];
        r.client.setNotificationHandler("notifications/progress", (n) => {
            notes.push({ at: r.clock.now, message: String(n.params.message) });
        });
        await callTool(
            r.client,
            "bugnet_redeem",
            { orderId: id, claim: first.structured.claim, handle: testHandle },
            { meta: { progressToken: "p1" } },
        );
        const payNote = `Pay $1.003 USDC here: http://127.0.0.1:8787/o/${id}`;
        expect(notes.map((n) => n.message)).toEqual(
            expect.arrayContaining([payNote, `waiting for Bugnet to confirm order ${id}`]),
        );
        for (const n of notes.filter((n) => n.message === payNote)) {
            expect(n.at).toBeLessThan(deadline + payLookMs);
        }
    });

    it("judges a settling answer by when it came, not when the look began", async () => {
        const r = await run(claudeCode, () => {});
        // The redeem's own look, which names the handle, sent at 4 min and answered 70 s later
        r.answer = (req) => {
            if (r.clock.now < testNow + 4 * 60_000 || req.handleSha256 === undefined)
                return undefined;
            if (req.claim === undefined) return undefined;
            r.clock.now += 70_000;
            return { status: "refused", orderId: req.orderId, reason: "settling" };
        };
        const res = await fund(r);
        expect(res.text).toMatch(/^redeem: Bugnet is still checking whether order /);
        expect(res.text).not.toMatch(/still confirming/);
    });

    it("never hands out the payment step for an order past its expiry", async () => {
        const r = await run(claudeCode, () => {});
        const first = await fund(r);
        const id = orderOf(r);
        const step = first.structured as unknown as AwaitingPayment;
        // A Payments clock a little behind the gateway's still calls the order open
        r.answer = (req) =>
            r.clock.now >= deadline && req.claim !== undefined
                ? {
                      status: "payment_required",
                      orderId: id,
                      payUrl: step.payUrl,
                      paymentRequired: { x402Version: 2, accepts: [{ amount: "1003000" }] },
                      kind: "allowance",
                      allowanceMicros: 1_000_000,
                      expiresAt: new Date(deadline).toISOString(),
                  }
                : undefined;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(res.text).toMatch(/^redeem: Bugnet is still checking whether order /);
        expect(res.structured).not.toHaveProperty("refusal");
    });
});

describe("a redeem that follows the neutral answer", () => {
    const deadline = testNow + 5 * 60_000;

    // An opened pay page and no money, so Payments answers settling until it decides
    function decideAt(r: Run, at: number): void {
        r.answer = (req) =>
            r.clock.now >= deadline && r.clock.now < at && req.claim !== undefined
                ? { status: "refused", orderId: req.orderId, reason: "settling" }
                : undefined;
    }

    it("holds in Claude Code until the order lapses, then names its own paid tool", async () => {
        const r = await run(claudeCode, () => {});
        decideAt(r, deadline + 80_000);
        const first = await fund(r);
        const id = orderOf(r);
        r.clock.now = deadline + 30_000;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(r.asked).toHaveLength(1);
        expect(res.text).toBe(expired(id, "bugnet_x402_budget"));
        expect(r.clock.now).toBeLessThanOrEqual(deadline + 30_000 + decideMs + payLookMs);
    });

    it("gives the neutral answer when the hold reaches Payments' decision bound", async () => {
        const r = await run(claudeCode, () => {});
        decideAt(r, Infinity);
        const first = await fund(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        r.clock.now = deadline + 30_000;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            handle: testHandle,
        });
        expect(res.text).toBe(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with the handle, orderId "${id}" and claim "${claim}" in a minute: it finishes ` +
                "the order if a payment landed, or answers that the order expired unpaid. Do " +
                "not pay this order again until bugnet_redeem answers.",
        );
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, claim, refusal: "settling" }),
        );
        expect(r.clock.now - (deadline + 30_000)).toBeLessThanOrEqual(
            decideMs + payLookMs + lookMs,
        );
    });

    it("finishes a payment that was really confirming, in the same call", async () => {
        const r = await run(claudeCode, () => {});
        const first = await fund(r);
        const id = orderOf(r);
        let confirming = 2;
        r.answer = (req) => {
            if (req.claim === undefined) return undefined;
            if (confirming-- > 0) return { status: "refused", orderId: id, reason: "settling" };
            r.payments.dev.pay(id);
            return undefined;
        };
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(res.isError).toBe(false);
        expect(r.enables).toHaveLength(1);
    });

    it("answers a client with no prompts that it cannot tell yet, never a payment", async () => {
        const r = await run("node", () => {});
        decideAt(r, deadline + 80_000);
        const first = await fund(r);
        const id = first.structured.orderId as string;
        const claim = first.structured.claim as string;
        r.clock.now = deadline + 30_000;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            handle: testHandle,
        });
        expect(res.text).toBe(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with the handle, orderId "${id}" and claim "${claim}" in a minute: it finishes ` +
                "the order if a payment landed, or answers that the order expired unpaid. Do " +
                "not pay this order again until bugnet_redeem answers.",
        );
        r.clock.now = deadline + 90_000;
        const later = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            handle: testHandle,
        });
        expect(later.text).toBe(expired(id, "bugnet_x402_budget"));
    });

    // An order of each kind, unpaid until past its life, then redeemed with one Payments request
    async function lapsed(tool: string, kinds: boolean) {
        const r = await run("node", () => {});
        r.kinds = kinds;
        const first =
            tool === "bugnet_extend"
                ? await extend(r)
                : tool === "bugnet_start"
                  ? await start(r)
                  : await fund(r);
        const id = first.structured.orderId as string;
        r.clock.now = testNow + 16 * 60_000;
        const sent = r.payments.orders.length;
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            ...(tool === "bugnet_start" ? {} : { handle: testHandle }),
        });
        return { id, res, requests: r.payments.orders.length - sent };
    }

    it.each(["bugnet_start", "bugnet_extend", "bugnet_x402_budget"])(
        "names %s for its own lapsed order, from the kind Payments sends",
        async (tool) => {
            const { id, res, requests } = await lapsed(tool, true);
            expect(res.text).toBe(expired(id, tool));
            expect(requests).toBe(1);
        },
    );

    it.each(["bugnet_start", "bugnet_extend", "bugnet_x402_budget"])(
        "keeps the generic text for a lapsed %s order when Payments sends no kind",
        async (tool) => {
            const { id, res, requests } = await lapsed(tool, false);
            expect(res.text).toBe(expired(id, "bugnet_start or bugnet_extend"));
            expect(requests).toBe(1);
        },
    );
});

describe("the tool limit while the call holds", () => {
    const awaiting: AwaitingPayment = {
        status: "payment_required",
        orderId: "ord_2",
        payUrl: "https://pay.bugnet.sh/o/ord_2",
        paymentRequired: { x402Version: 2, accepts: [{ amount: "1003000" }] },
        kind: "allowance",
        allowanceMicros: 1_000_000,
    };
    const ctx = {
        mcpReq: { _meta: {}, send: async () => ({}), notify: async () => {} },
    } as unknown as ServerContext;
    const server = { server: {} } as unknown as McpServer;

    function held() {
        const clock = { now: testNow };
        const deps = testDeps({
            payments: testPayments(() => awaiting),
            now: () => clock.now,
            sleep: async (ms) => {
                clock.now += ms;
            },
        });
        const extensions: number[] = [];
        const within = <T>(work: () => Promise<T>) =>
            withToolCall(new AbortController().signal, work, (ms) => extensions.push(ms));
        return { clock, deps, extensions, within };
    }

    it("covers a watch to the end of Payments' decision window, then one tool budget", async () => {
        const { clock, deps, extensions, within } = held();
        const end = testNow + 30_000;
        await within(() => watchOrder(deps, ctx, awaiting, "c".repeat(43), end));
        expect(extensions[0]).toBeGreaterThanOrEqual(end + decideMs - testNow);
        expect(extensions.at(-1)).toBe(deps.config.limits.tool_budget);
        expect(clock.now).toBeGreaterThanOrEqual(end + decideMs);
        expect(clock.now).toBeLessThanOrEqual(end + decideMs + payLookMs);
    });

    it("covers a prompt's whole wait, then one tool budget", async () => {
        const { deps, extensions, within } = held();
        const wait = promptWait(awaiting, null, deps.config.limits.pay_wait, testNow);
        await within(() => waitWithPrompt(deps, server, ctx, awaiting, "c".repeat(43), null));
        expect(extensions[0]).toBeGreaterThanOrEqual(wait);
        expect(extensions.at(-1)).toBe(deps.config.limits.tool_budget);
    });

    it("covers a settling hold to Payments' decision bound, then one tool budget", async () => {
        const { clock, deps, extensions, within } = held();
        const settling: OrderResult = { status: "refused", orderId: "ord_2", reason: "settling" };
        deps.payments = testPayments(() => settling);
        await within(() => holdSettling(deps, ctx, settling, "ord_2", "c".repeat(43)));
        expect(extensions[0]).toBeGreaterThanOrEqual(decideMs);
        expect(extensions.at(-1)).toBe(deps.config.limits.tool_budget);
        expect(clock.now - testNow).toBeLessThanOrEqual(decideMs + payLookMs);
    });
});

describe("a pay prompt whose call is aborted", () => {
    const ctx = {
        mcpReq: { _meta: {}, send: async () => ({}), notify: async () => {} },
    } as unknown as ServerContext;
    const server = { server: {} } as unknown as McpServer;
    const claimOf = (a: OrderResult) => (a as AwaitingPayment).claim as string;
    const terms = {
        extend: {
            kind: "extend",
            packageId: "more-10m",
            amountMicros: 40_000,
            description: "d",
            handleSha256: handleHash(testHandle),
        },
        start: { kind: "start", packageId: "small-10m", amountMicros: 50_000, description: "d" },
    } as const;

    interface Setup {
        payAt?: number;
        // Payments answers settling to claim looks from the first time until the second
        settle?: [number, number];
        // How many applies the router answers Unavailable to, after a whole tool budget
        failApplies?: number;
        // The router refuses the extension for good
        refuseApplies?: boolean;
    }

    // A gateway whose order looks can abort the running call and pay the order at given times
    function setup(o: Setup = {}) {
        const clock = { now: testNow };
        const rec = recordingLog();
        const extended: ExtendPlacementRequest[] = [];
        const applies = { tried: 0 };
        const hooks: { onLook?: () => void } = {};
        let abort: AbortController | null = null;
        let looks = 0;
        const payments: TestPayments = testPayments(
            async (req) => {
                looks += 1;
                hooks.onLook?.();
                // The third look of a prompt is where the client goes away
                if (abort !== null && looks === 3) abort.abort();
                const [from, to] = o.settle ?? [Infinity, Infinity];
                if (req.claim !== undefined && clock.now >= from && clock.now < to) {
                    return { status: "refused", orderId: req.orderId, reason: "settling" };
                }
                if (o.payAt !== undefined && clock.now >= o.payAt && req.orderId) {
                    payments.dev.pay(req.orderId);
                }
                return payments.dev.order(req);
            },
            { requirePayment: true, now: () => clock.now },
        );
        const deps = testDeps({
            payments,
            log: rec.log,
            now: () => clock.now,
            sleep: async (ms) => {
                clock.now += ms;
                await new Promise((r) => setImmediate(r));
            },
            router: fakeRouter({
                extendPlacement: (req) => {
                    applies.tried += 1;
                    if (o.refuseApplies) throw routerError(Code.FailedPrecondition);
                    if (applies.tried <= (o.failApplies ?? 0)) {
                        // A blip as long as a whole call, so the extension's own retries give up
                        clock.now += 44_000;
                        throw routerError(Code.Unavailable);
                    }
                    extended.push(req);
                    return {
                        placement: placement(PlacementState.READY, {
                            deadline: timestampFromMs(testNow + 20 * 60_000),
                        }),
                    };
                },
            }),
        });
        // Runs one prompt for the order under a call the third look aborts
        const prompt = async (step: AwaitingPayment, tool: "bugnet_extend" | "bugnet_start") => {
            abort = new AbortController();
            looks = 0;
            const args = {
                orderId: step.orderId,
                claim: claimOf(step),
                ...(tool === "bugnet_extend" ? { handle: testHandle } : { quoteId: "q" }),
            };
            const call = abort.signal;
            await withToolCall(call, () => redeemWithPrompt(deps, server, ctx, step, args, tool));
            abort = null;
        };
        const order = async (kind: "extend" | "start") =>
            (await payments.dev.order(terms[kind])) as AwaitingPayment;
        const watched = (id: string) =>
            rec.lines.filter((l) => l.includes("aborted pay prompt") && l.includes(id));
        const outcome = (id: string) =>
            (JSON.parse(watched(id)[0] as string) as { outcome: string }).outcome;
        return { clock, rec, extended, applies, hooks, payments, prompt, order, watched, outcome };
    }

    it("applies an extension paid after the call went away", async () => {
        const t = setup({ payAt: testNow + 60_000 });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.extended).toHaveLength(1);
        expect(JSON.parse(t.watched(step.orderId)[0] as string)).toEqual(
            expect.objectContaining({ orderId: step.orderId, outcome: "applied" }),
        );
        expect(t.rec.lines.join("\n")).not.toContain(claimOf(step));
    });

    it("stops watching an unpaid order when the prompt would have closed", async () => {
        const t = setup();
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(JSON.parse(t.watched(step.orderId)[0] as string)).toEqual(
            expect.objectContaining({ outcome: "unpaid" }),
        );
        expect(t.extended).toEqual([]);
        expect(t.clock.now - testNow).toBeGreaterThanOrEqual(5 * 60_000);
        expect(t.clock.now - testNow).toBeLessThanOrEqual(5 * 60_000 + 2 * payLookMs);
    });

    it("starts no second watcher when the same order's call goes away again", async () => {
        const t = setup();
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await t.prompt({ ...step, claim: claimOf(step) }, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        await new Promise((r) => setImmediate(r));
        expect(t.watched(step.orderId)).toHaveLength(1);
    });

    const close = testNow + 5 * 60_000;

    it("follows a payment still confirming past the prompt's close and applies it once", async () => {
        const t = setup({ settle: [close - 4_000, close + 15_000], payAt: close + 15_000 });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.outcome(step.orderId)).toBe("applied");
        expect(t.extended).toHaveLength(1);
    });

    it("logs settling when Payments is still deciding at the order's expiry and its window", async () => {
        const t = setup({ settle: [close - 4_000, Infinity] });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.outcome(step.orderId)).toBe("settling");
        expect(t.extended).toEqual([]);
        // The extension order lives 15 minutes, and Payments decides within decideMs of that
        const bound = testNow + 15 * 60_000 + decideMs;
        expect(t.clock.now).toBeGreaterThanOrEqual(bound);
        expect(t.clock.now).toBeLessThanOrEqual(bound + payLookMs);
    });

    it("retries an apply the router could not confirm, and applies the extension once", async () => {
        const t = setup({ payAt: testNow + 60_000, failApplies: 1 });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.outcome(step.orderId)).toBe("applied");
        expect(t.applies.tried).toBe(2);
        expect(t.extended).toHaveLength(1);
    });

    it("ends as refused_refunded when the router refuses the extension for good", async () => {
        const t = setup({ payAt: testNow + 60_000, refuseApplies: true });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.outcome(step.orderId)).toBe("refused_refunded");
        expect(t.applies.tried).toBe(1);
        expect(t.payments.abandoned).toEqual([{ orderId: step.orderId, reason: "not_applied" }]);
    });

    it("ends as not_confirmed when the apply keeps failing until the prompt would close", async () => {
        const t = setup({ payAt: testNow + 60_000, failApplies: Infinity });
        const step = await t.order("extend");
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        expect(t.outcome(step.orderId)).toBe("not_confirmed");
        expect(t.extended).toEqual([]);
        expect(t.clock.now).toBeGreaterThanOrEqual(close);
    });

    it("watches to the later close when a second prompt for the order is aborted", async () => {
        const t = setup();
        const step = await t.order("extend");
        const second: { at?: number; done?: Promise<void> } = {};
        t.hooks.onLook = () => {
            if (second.done === undefined && t.clock.now >= testNow + 2 * 60_000) {
                second.at = t.clock.now;
                second.done = t.prompt(step, "bugnet_extend");
            }
        };
        await t.prompt(step, "bugnet_extend");
        await vi.waitFor(() => expect(t.watched(step.orderId)).toHaveLength(1));
        await second.done;
        expect(t.outcome(step.orderId)).toBe("unpaid");
        const later = (second.at as number) + 5 * 60_000;
        expect(t.clock.now).toBeGreaterThanOrEqual(later);
        expect(t.clock.now).toBeLessThanOrEqual(later + 4 * payLookMs);
    });

    it("applies an allowance paid after the call went away, enabling the service once", async () => {
        const r = await run("node", () => {});
        const first = await fund(r);
        const id = first.structured.orderId as string;
        const claim = first.structured.claim as string;
        const step = {
            ...((await r.payments.dev.order({ orderId: id, claim })) as AwaitingPayment),
            claim,
        };
        const abort = new AbortController();
        let looks = 0;
        r.answer = (req) => {
            if (req.claim === undefined) return undefined;
            looks += 1;
            if (looks === 3) abort.abort();
            if (r.clock.now >= testNow + 60_000) r.payments.dev.pay(id);
            return undefined;
        };
        const args = { orderId: id, claim, handle: testHandle };
        await withToolCall(abort.signal, () =>
            redeemWithPrompt(r.deps, server, ctx, step, args, "bugnet_x402_budget"),
        );
        const lines = () => r.lines.filter((l) => l.includes("aborted pay prompt"));
        await vi.waitFor(() => expect(lines()).toHaveLength(1));
        expect(JSON.parse(lines()[0] as string)).toEqual(
            expect.objectContaining({ orderId: id, outcome: "applied" }),
        );
        expect(r.enables).toHaveLength(1);
        expect(r.lines.join("\n")).not.toContain(claim);
    });

    it("leaves a start to the agent, since a sandbox nobody knows of is waste", async () => {
        const t = setup({ payAt: testNow + 60_000 });
        const step = await t.order("start");
        let looks = 0;
        t.hooks.onLook = () => {
            looks += 1;
        };
        await t.prompt(step, "bugnet_start");
        // A watcher's first look comes before the call returns, so these are the prompt's own three
        expect(looks).toBe(3);
        expect(t.watched(step.orderId)).toEqual([]);
    });
});

describe("a prompt that outlives its order, with no expiry from Payments", () => {
    it("names the paid tool of the order's own kind, not the tool that showed it", async () => {
        const r = await run(claudeCode, () => {});
        r.expiry = false;
        r.kinds = false;
        const first = await fund(r);
        const id = orderOf(r);
        const res = await callTool(r.client, "bugnet_extend", {
            handle: testHandle,
            packageId: "more-10m",
            confirmPriceUsd: "0.04",
            orderId: id,
            claim: first.structured.claim,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.asked[1]?.message).toBe(
            "Pay $1.003 USDC to fund x402 calls in your Bugnet sandbox",
        );
        expect(res.isError).toBe(true);
        expect(res.text).toBe(
            `payment refused: order_expired. Order ${id} can no longer be paid. Start a new ` +
                "order with bugnet_x402_budget and no orderId, once the user agrees to its price.",
        );
        expect(r.extends).toEqual([]);
    });
});

describe("the prompt's words and wait", () => {
    const step = (over: Partial<AwaitingPayment> = {}): AwaitingPayment => ({
        status: "payment_required",
        orderId: "ord_2",
        payUrl: "https://pay.bugnet.sh/o/ord_2",
        paymentRequired: { x402Version: 2, accepts: [{ amount: "1003000" }] },
        ...over,
    });

    it("names what Payments says the order buys before what the calling tool expects", () => {
        expect(
            promptMessage(step({ kind: "allowance", allowanceMicros: 1_000_000 }), "extend"),
        ).toBe("Pay $1.003 USDC to fund x402 calls in your Bugnet sandbox");
        expect(promptMessage(step({ kind: "extend" }), "allowance")).toBe(
            "Pay $1.003 USDC to add time to your Bugnet sandbox",
        );
    });

    it("falls back on the calling tool's kind, then on plain words, when Payments names none", () => {
        expect(promptMessage(step(), "extend")).toBe(
            "Pay $1.003 USDC to add time to your Bugnet sandbox",
        );
        expect(promptMessage(step(), null)).toBe("Pay $1.003 USDC for your Bugnet sandbox");
        expect(
            promptMessage(step({ paymentRequired: { x402Version: 2, accepts: [] } }), "start"),
        ).toBe("Pay in USDC to start your Bugnet sandbox");
    });

    it("gives an order that carries an allowance Payments' 5-minute life", () => {
        expect(orderLife(step({ kind: "allowance", allowanceMicros: 1_000_000 }), null)).toBe(
            5 * 60_000,
        );
        expect(orderLife(step({ kind: "start", allowanceMicros: 1_000_000 }), null)).toBe(
            5 * 60_000,
        );
        expect(orderLife(step({ kind: "start", allowanceMicros: 0 }), null)).toBe(15 * 60_000);
        expect(orderLife(step({ kind: "extend", allowanceMicros: 0 }), null)).toBe(15 * 60_000);
        expect(orderLife(step(), "extend")).toBe(15 * 60_000);
        // A start whose allowance is not known could carry one, so it gets the shorter life
        expect(orderLife(step(), "start")).toBe(5 * 60_000);
        expect(orderLife(step(), null)).toBe(5 * 60_000);
    });

    const payWait = 5 * 60_000;
    const at = (ms: number) => new Date(testNow + ms).toISOString();

    it("waits until a minute before the expiry Payments names, never past pay_wait", () => {
        const start = { kind: "start", allowanceMicros: 0 } as const;
        const allowance = { kind: "allowance", allowanceMicros: 1_000_000 } as const;
        const wait = (over: Partial<AwaitingPayment>) =>
            promptWait(step(over), null, payWait, testNow);
        expect(wait({ ...start, expiresAt: at(15 * 60_000) })).toBe(payWait);
        expect(wait({ ...start, expiresAt: at(3 * 60_000) })).toBe(2 * 60_000);
        // A replayed allowance order, whose kind alone would allow 4 minutes
        expect(wait({ ...allowance, expiresAt: at(90_000) })).toBe(30_000);
        expect(wait({ ...allowance, expiresAt: at(30_000) })).toBe(0);
        expect(wait({ ...allowance, expiresAt: at(-1_000) })).toBe(0);
    });

    it("falls back on the order's life by kind when Payments names no readable expiry", () => {
        const allowance = { kind: "allowance", allowanceMicros: 1_000_000 } as const;
        expect(promptWait(step(allowance), null, payWait, testNow)).toBe(4 * 60_000);
        expect(
            promptWait(step({ kind: "start", allowanceMicros: 0 }), null, payWait, testNow),
        ).toBe(payWait);
        for (const bad of ["soon", "2026-11-05", "2026-11-05T12:30:00+02:00", "", 1_234]) {
            const odd = step({ ...allowance, expiresAt: bad as string });
            expect(promptWait(odd, null, payWait, testNow), String(bad)).toBe(4 * 60_000);
        }
    });
});

describe("bugnet_redeem in Claude Code", () => {
    it("shows the prompt again for an order still unpaid and starts the sandbox once paid", async () => {
        const r = await run(claudeCode, () => {});
        const first = await start(r);
        const id = orderOf(r);
        r.onPrompt = pay;
        const res = await callTool<Record<string, unknown>>(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            quoteId: first.quoteId,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.asked[1]).toEqual({
            url: `http://127.0.0.1:8787/o/${id}`,
            message: "Pay $0.05 USDC to start your Bugnet sandbox",
            elicitationId: promptOf(id),
        });
        expect(r.asked[1]?.elicitationId).not.toBe(r.asked[0]?.elicitationId);
        expect(r.closed).toEqual(r.asked.map((a) => a.elicitationId));
        expect(res.isError).toBe(false);
        expect(res.structured).toEqual(expect.objectContaining({ handle: testHandle }));
        expect(ordersOf(r.payments, "start")).toHaveLength(1);
    });

    it("says the prompt closed unpaid again and gives the pay line", async () => {
        const r = await run(claudeCode, () => {});
        const first = await start(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        const res = await callTool<{ message: string }>(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            quoteId: first.quoteId,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.closed).toHaveLength(2);
        expect(res.isError).toBe(true);
        expect(res.structured.message).toBe(
            closedGuide(
                id,
                "$0.05",
                `call bugnet_redeem again with orderId and claim (orderId "${id}", claim ` +
                    `"${claim}", quoteId "${first.quoteId}"). It waits for the payment, for up ` +
                    "to 10 minutes in all.",
            ),
        );
    });

    it("finishes a paid order with no prompt", async () => {
        const r = await run(claudeCode, () => {});
        const first = await start(r);
        const id = orderOf(r);
        r.payments.dev.pay(id);
        const res = await callTool<Record<string, unknown>>(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            quoteId: first.quoteId,
        });
        expect(r.asked).toHaveLength(1);
        expect(res.isError).toBe(false);
        expect(res.structured).toEqual(expect.objectContaining({ handle: testHandle }));
    });

    it("gives any other client the payment step, with no prompt", async () => {
        const r = await run("node", () => {});
        const first = await start(r);
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: first.structured.orderId,
            claim: first.structured.claim,
            quoteId: first.quoteId,
        });
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/\nOrder \S+ is not paid yet/);
    });

    it("shows the prompt again for an unpaid extension and extends the sandbox once paid", async () => {
        const r = await run(claudeCode, () => {});
        const first = await extend(r);
        const id = orderOf(r);
        r.onPrompt = pay;
        const res = await callTool<Record<string, unknown>>(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            handle: testHandle,
        });
        expect(r.asked[1]?.message).toBe("Pay $0.04 USDC to add time to your Bugnet sandbox");
        expect(r.closed).toEqual(r.asked.map((a) => a.elicitationId));
        expect(res.isError).toBe(false);
        expect(r.extends).toHaveLength(1);
    });
});

describe("a call that carries a payment in Claude Code", () => {
    it("gets the payment step with no prompt", async () => {
        const r = await run(claudeCode, pay);
        const q = await callTool<{ quoteId: string }>(r.client, "bugnet_quote", {
            workload: "script",
        });
        const res = await callTool(
            r.client,
            "bugnet_start",
            { quoteId: q.structured.quoteId, packageId: "small-10m", confirmPriceUsd: "0.05" },
            { meta: { "x402/payment": { x402Version: 2 } } },
        );
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/\nPay \$0\.05 USDC here: /);
    });
});
