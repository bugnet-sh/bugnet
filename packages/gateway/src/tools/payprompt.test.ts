import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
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
import type { AwaitingPayment, OrderRequest, OrderResult } from "../payments/port.ts";
import { orderLife, payLookMs, promptMessage } from "./payprompt.ts";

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
    answer?: (req: OrderRequest) => OrderResult | undefined;
    // The gateway's clock, which the dev ledger shares
    clock: { now: number };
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
): Promise<Run> {
    const clock = { now: testNow };
    const hooks: { answer?: Run["answer"] } = {};
    const payments: TestPayments = testPayments(
        async (req) => hooks.answer?.(req) ?? payments.dev.order(req),
        { requirePayment: true, now: () => clock.now },
    );
    const extended: ExtendPlacementRequest[] = [];
    const enables: EnableX402Request[] = [];
    const deps = testDeps({
        config: testConfig(
            'listen_addr = "127.0.0.1:0"\npublic_url = "http://127.0.0.1"\n[x402]\nenabled = true\n',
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

const fund = (r: Run, more: Record<string, unknown> = {}) =>
    callTool<Record<string, unknown>>(r.client, "bugnet_x402_budget", {
        handle: testHandle,
        amountUsd: "1.00",
        confirmPriceUsd: "1.003",
        services: [testChatLine],
        ...more,
    });

// The claim the gateway looked at the order with, which the agent never saw on the prompt path
const lookClaim = (r: Run): string =>
    (r.payments.orders.find((o) => o.claim !== undefined)?.claim as string) ?? "";

// A prompt's whole wait on a start or extend order, which outlives it, on the test clock
const promptWait = 5 * 60_000;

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
        const r = await run(claudeCode, () => {});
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
        settleAfter(r, testNow + promptWait, 2);
        const res = await extend(r);
        expect(res.isError).toBe(false);
        expect(r.extends).toHaveLength(1);
    });

    it("names the claim when the payment is still confirming at the end of the call", async () => {
        const r = await run(claudeCode, () => {});
        settleAfter(r, testNow + promptWait);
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
        const first = await start(r);
        const id = orderOf(r);
        const claim = first.structured.claim as string;
        settleAfter(r, testNow + 2 * promptWait);
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim,
            quoteId: first.quoteId,
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain(
            `redeem: Bugnet is still checking whether order ${id} was paid. Call bugnet_redeem ` +
                `with orderId "${id}", claim "${claim}" and quoteId "${first.quoteId}" in a ` +
                "minute: it finishes the order if the payment landed, or answers that the " +
                "order expired unpaid. Do not pay it again before then.",
        );
        expect(res.text).not.toMatch(/still confirming/);
        expect(res.structured).toEqual(
            expect.objectContaining({ orderId: id, claim, refusal: "settling" }),
        );
    });

    it("names the claim when Payments cannot be reached after the prompt", async () => {
        const r = await run(claudeCode, () => {});
        r.answer = (req) => {
            if (r.clock.now >= testNow + promptWait && req.claim !== undefined) {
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

describe("a prompt for an order near the end of its life", () => {
    it("says an allowance order expired and names the tool that makes a new one", async () => {
        const r = await run(claudeCode, () => {});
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
