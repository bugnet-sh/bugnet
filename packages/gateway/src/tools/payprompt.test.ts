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
    const payments = testPayments(undefined, { requirePayment: true });
    const clock = { now: testNow };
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

const fund = (r: Run) =>
    callTool<Record<string, unknown>>(r.client, "bugnet_x402_budget", {
        handle: testHandle,
        amountUsd: "1.00",
        confirmPriceUsd: "1.003",
        services: [testChatLine],
    });

const ordersOf = (p: TestPayments, kind: string) =>
    p.orders.filter((o) => "kind" in o && o.kind === kind);

// The order a prompt names, read from its pay link
const orderOf = (r: Run, n = 0) => r.asked[n]?.url.split("/o/")[1] ?? "";

// Each prompt has its own id, named after its order
const promptOf = (id: string) =>
    expect.stringMatching(new RegExp(`^bugnet-pay-${id}-[0-9a-f]{8}$`));

const closedLine = (id: string, price: string) =>
    `\nPay ${price} USDC here: http://127.0.0.1:8787/o/${id}\nThe pay prompt closed before ` +
    `order ${id} was paid. Write the line above, exactly as it is, in your reply to the user ` +
    "before your next tool call";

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
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(closedLine(id, "$0.05"));
        expect(res.text).toContain(
            "Then, in the same turn and without waiting for the user, call bugnet_redeem with " +
                `orderId and claim (orderId "${id}", claim "`,
        );
        expect(res.text).not.toMatch(/has its pay link from a prompt/);
        expect(ordersOf(r.payments, "start")).toHaveLength(1);
    });

    it("gives any other client the payment step at once, with no prompt", async () => {
        const r = await run("node", pay);
        const res = await start(r);
        expect(r.asked).toEqual([]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(
            /\nPay \$0\.05 USDC here: http:\/\/127\.0\.0\.1:8787\/o\/\S+\nWrite /,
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
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(closedLine(id, "$0.04"));
        expect(res.text).toMatch(/claim "[A-Za-z0-9_-]{43}" and this sandbox's handle\)\./);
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
        expect(r.closed).toEqual([r.asked[0]?.elicitationId]);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(closedLine(id, "$1.003"));
        expect(r.enables).toEqual([]);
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
            message: "Pay $0.05 USDC for your Bugnet sandbox",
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
        const res = await callTool(r.client, "bugnet_redeem", {
            orderId: id,
            claim: first.structured.claim,
            quoteId: first.quoteId,
        });
        expect(r.asked).toHaveLength(2);
        expect(r.closed).toHaveLength(2);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(closedLine(id, "$0.05"));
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
});
