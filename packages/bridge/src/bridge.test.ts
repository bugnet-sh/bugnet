import { PlacementState } from "@bugnet/gateway/gen";
import {
    packageOption,
    placement,
    routerError,
    testConfig,
    testPayments,
    type RouterImpl,
    type TestPayments,
} from "@bugnet/gateway/testing";
import {
    Client,
    ProtocolError as ClientProtocolError,
    ProtocolError as RemoteProtocolError,
    StreamableHTTPClientTransport,
    type CallToolResult,
    type Progress,
} from "@modelcontextprotocol/client";
import { Code } from "@connectrpc/connect";
import { CLIENT_CAPABILITIES_META_KEY, inputRequired } from "@modelcontextprotocol/server";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBase58Decoder } from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keySigner, signerFromBytes } from "./keyfile.ts";
import { KeyPayer, routeAllowances } from "./keypay.ts";
import { stderrLog } from "./log.ts";
import { SpendLedger } from "./spend.ts";
import {
    linkState,
    lostLinkText,
    paymentStepResult,
    pollForMs,
    promptClosedText,
    promptTimeoutText,
    redeemLaterResult,
} from "./linkpay.ts";
import { notPaidLine } from "./notpaid.ts";
import { afterPaymentText, spentOrderText, unpaidText, type PublicOrderState } from "./orders.ts";
import {
    solanaMainnet,
    usdcMint,
    type OrderPayer,
    type PayOutcome,
    type PaymentStep,
} from "./pay.ts";
import type { X402PaymentRequired } from "./payment.ts";
import type { CallOptions, RemoteResult, RemoteTools } from "./remote.ts";
import type { BridgePay } from "./bridge.ts";
import {
    connectBridge,
    devPay,
    drained,
    fakeGateway,
    grantRouter,
    holdWaits,
    payingPayer,
    testHandle,
    testNow,
    testPayOrigin,
    type BridgeSetup,
    type ConnectedBridge,
    type FakeGateway,
} from "./testing/harness.ts";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of open.splice(0)) await close();
});

const required: X402PaymentRequired = {
    x402Version: 2,
    accepts: [
        { scheme: "exact", network: "solana", amount: "50000", payTo: "Pay1", asset: "USDC" },
    ],
};

const startRouter: RouterImpl = {
    ...grantRouter,
    estimate: () => ({ options: [packageOption("small-10m", 50_000n)] }),
    createPlacement: () => ({ handle: testHandle, placement: placement(PlacementState.READY) }),
    getPlacement: () => ({ placement: placement(PlacementState.READY) }),
};

// Payments that ask for an x402 payment until one is attached
function x402Payments(): TestPayments {
    return testPayments((req) =>
        req.payment === undefined
            ? {
                  status: "payment_required",
                  orderId: "o1",
                  payUrl: "https://pay.bugnet.sh/o/o1",
                  paymentRequired: required,
              }
            : {
                  status: "paid",
                  orderId: "o1",
                  orderToken: "order-token",
                  payer: "Payer1",
                  kind: "start",
                  packageId: "small-10m",
                  amountMicros: 50_000,
                  paymentResponse: { success: true },
              },
    );
}

async function gateway(
    payments = x402Payments(),
): Promise<FakeGateway & { payments: TestPayments }> {
    const gw = await fakeGateway(startRouter, { payments });
    open.push(gw.close);
    return { ...gw, payments };
}

async function direct(url: string): Promise<Client> {
    const client = new Client({ name: "direct", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    open.push(() => client.close());
    return client;
}

async function bridge(setup: BridgeSetup): Promise<ConnectedBridge> {
    const b = await connectBridge(setup);
    open.push(b.close);
    return b;
}

// What the bridge's client and a direct client must agree on, the connection's own stamp aside
function comparable(r: unknown): unknown {
    const copy = JSON.parse(JSON.stringify(r)) as { _meta?: Record<string, unknown> };
    if (copy._meta) {
        delete copy._meta["io.modelcontextprotocol/serverInfo"];
        if (Object.keys(copy._meta).length === 0) delete copy._meta;
    }
    return copy;
}

async function quoteId(client: Client): Promise<string> {
    const q = await client.callTool({ name: "bugnet_quote", arguments: { workload: "script" } });
    return (q.structuredContent as { quoteId: string }).quoteId;
}

const startArgs = (quote: string) => ({
    quoteId: quote,
    packageId: "small-10m",
    confirmPriceUsd: "0.05",
});

describe.each(["legacy", "modern"] as const)("the bridge, %s client", (era) => {
    it("lists the gateway's tools without the put grant tool, plus its own", async () => {
        const gw = await gateway();
        const b = await bridge({ gateway: gw.url, era });
        const mine = await b.client.listTools();
        const theirs = await (await direct(gw.url)).listTools();
        expect(theirs.tools.map((t) => t.name)).toContain("bugnet_secret_put_grant");
        const expected = theirs.tools.filter((t) => t.name !== "bugnet_secret_put_grant");
        expect(mine.tools.slice(0, -1)).toEqual(expected);
        expect(mine.tools.at(-1)?.name).toBe("bugnet_secret_from_env");
        expect(mine.tools.at(-1)?.description?.length).toBeLessThan(600);
        // A \p class in a pattern means something else to a validator without the u flag
        expect(JSON.stringify(mine.tools.at(-1)?.inputSchema)).not.toMatch(/\\\\p/);
    });

    it("forwards the gateway's instructions", async () => {
        const gw = await gateway();
        const b = await bridge({ gateway: gw.url, era });
        const instructions = (await direct(gw.url)).getInstructions();
        expect(instructions).toMatch(/^Bugnet runs code/);
        expect(b.client.getInstructions()).toBe(instructions);
    });

    it("returns a gateway result unchanged", async () => {
        const gw = await gateway();
        const b = await bridge({ gateway: gw.url, era });
        const viaBridge = await b.client.callTool({
            name: "bugnet_quote",
            arguments: { workload: "script" },
        });
        const viaDirect = await (
            await direct(gw.url)
        ).callTool({
            name: "bugnet_quote",
            arguments: { workload: "script" },
        });
        expect(viaBridge.isError).toBeFalsy();
        const strip = (r: unknown) => {
            const c = comparable(r) as { structuredContent: { quoteId?: string } };
            delete c.structuredContent.quoteId;
            return JSON.stringify(c).replace(/q2\.[A-Za-z0-9_.-]+/g, "q2.x");
        };
        expect(strip(viaBridge)).toBe(strip(viaDirect));
    });

    it("passes the payment step back unchanged when no signer is set", async () => {
        const gw = await gateway();
        const b = await bridge({ gateway: gw.url, era });
        const viaBridge = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        expect(viaBridge.isError).toBe(true);
        expect(viaBridge.structuredContent).toEqual(
            expect.objectContaining({ ...required, orderId: "o1" }),
        );
        const d = await direct(gw.url);
        const viaDirect = await d.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(d)),
        });
        expect(comparable(viaBridge)).toEqual(comparable(viaDirect));
    });

    it("carries the client's x402 payment in _meta to Payments and back", async () => {
        const gw = await gateway();
        const b = await bridge({ gateway: gw.url, era });
        const payment = { x402Version: 2, payload: { transaction: "signed-tx" } };
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
            _meta: { "x402/payment": payment, "claudecode/toolUseId": "toolu_pay" },
        });
        expect(r.isError).toBeFalsy();
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(r._meta?.["x402/payment-response"]).toEqual({ success: true });
        expect(gw.payments.orders).toEqual([
            expect.objectContaining({ payment, idempotencyKey: "toolu_pay" }),
        ]);
    });
});

/* A gateway stand-in that records what reaches it */

interface FakeRemote extends RemoteTools {
    calls: { params: Record<string, unknown>; opts: CallOptions }[];
    up: boolean;
}

function fakeRemote(
    answer: (
        params: Record<string, unknown>,
        opts: CallOptions,
    ) => RemoteResult | Promise<RemoteResult>,
): FakeRemote {
    const remote: FakeRemote = {
        calls: [],
        up: true,
        instructions: () => "fake instructions",
        listTools: async () => {
            if (!remote.up) throw new Error("connect ECONNREFUSED 127.0.0.1:443");
            return [
                { name: "bugnet_status", inputSchema: { type: "object" } },
                { name: "bugnet_secret_put_grant", inputSchema: { type: "object" } },
            ];
        },
        callTool: async (params, opts) => {
            if (!remote.up) throw new Error("connect ECONNREFUSED 127.0.0.1:443");
            remote.calls.push({ params, opts });
            return answer(params, opts);
        },
    };
    return remote;
}

const done: CallToolResult = {
    content: [{ type: "text", text: "fine" }],
    structuredContent: { message: "fine" },
};

const requirePayments = () => testPayments(undefined, { requirePayment: true });
const key = "start\0small-10m";
const standInOrder = "ord_abcdefghijklmnopqrstuvwxyz";
const standInClaim = "Ab3_".repeat(10) + "xY-";
const standInArgs = { quoteId: "q", packageId: "small-10m", confirmPriceUsd: "0.05" };
const standInStep: PaymentStep = {
    tool: "bugnet_start",
    orderId: standInOrder,
    claim: standInClaim,
    payUrl: `${testPayOrigin}/o/${standInOrder}`,
    amountMicros: 50_000,
};
const allowanceKey = `allowance\0${testHandle}`;
const budgetArgs = { handle: testHandle, amountUsd: "1.00", confirmPriceUsd: "1.003" };
const otherHandle = "sbx_" + "b".repeat(26);

// A gateway with x402 on whose router takes every service and enables at once
async function budgetGateway(
    payments = requirePayments(),
): Promise<FakeGateway & { payments: TestPayments }> {
    const gw = await fakeGateway(
        { ...grantRouter, checkX402: () => ({}), enableX402: () => ({ services: [] }) },
        {
            config: testConfig(
                'listen_addr = "127.0.0.1:0"\n[tools]\nrequire_user_approval = false\n[x402]\nenabled = true',
            ),
            payments,
        },
    );
    open.push(gw.close);
    return { ...gw, payments };
}

// The gateway's v2 payment step for the stand-in's order, with any field replaced
function stepResult(over: Record<string, unknown> = {}): CallToolResult {
    const due = {
        x402Version: 2,
        accepts: [
            {
                scheme: "exact",
                network: solanaMainnet,
                asset: usdcMint,
                amount: "50000",
                payTo: "P",
                extra: { memo: standInOrder },
            },
        ],
    };
    return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(due) }],
        structuredContent: {
            ...due,
            message: "pay",
            orderId: standInOrder,
            claim: standInClaim,
            payUrl: `${testPayOrigin}/o/${standInOrder}`,
            ...over,
        },
    };
}

describe.each(["legacy", "modern"] as const)("paying with pay, %s client", (era) => {
    it("pays a payment step once with pay and returns the sandbox", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments);
        const started = new Set<string>();
        const b = await bridge({
            gateway: gw.url,
            era,
            deps: { pay: devPay(gw.payments, payer), started },
        });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
            _meta: { "claudecode/toolUseId": "toolu_pay1" },
        });
        expect(r.isError).toBeFalsy();
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        const { step, maxMicros } = payer.calls[0]!;
        expect(maxMicros).toBe(50_000);
        expect(step).toMatchObject({
            tool: "bugnet_start",
            amountMicros: 50_000,
            payUrl: `${testPayOrigin}/o/${step.orderId}`,
        });
        expect(gw.payments.orders).toHaveLength(2);
        expect(gw.payments.orders[1]).toEqual({
            orderId: step.orderId,
            claim: step.claim,
            idempotencyKey: "toolu_pay1",
        });
        expect(started).toEqual(new Set([testHandle]));
        expect(b.lines.join("\n")).not.toContain(step.claim);
    });

    it("keeps a paid order whose start failed, says so with the claim, and uses it next time", async () => {
        let creates = 0;
        const router: RouterImpl = {
            ...startRouter,
            createPlacement: () => {
                if (creates++ === 0) throw routerError(Code.Unavailable);
                return { handle: testHandle, placement: placement(PlacementState.READY) };
            },
        };
        const payments = requirePayments();
        const gw = await fakeGateway(router, { payments });
        open.push(gw.close);
        const payer = payingPayer(payments);
        const pay = devPay(payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const step = payer.calls[0]!.step;
        expect(first.isError).toBe(true);
        const texts = first.content as { type: string; text: string }[];
        expect(texts.at(-1)!.text.endsWith(afterPaymentText(step))).toBe(true);
        expect(pay.orders.heldFor(key)?.state).toBe("paid");
        const second = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((second.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        expect(payments.orders.slice(1).map((o) => [o.orderId, o.claim])).toEqual([
            [step.orderId, step.claim],
            [step.orderId, step.claim],
        ]);
        expect(pay.orders.heldFor(key)).toBeUndefined();
        // A held order from an earlier call is redeemed by claim, never by sending a payment
        expect(payments.orders.slice(1).every((o) => o.payment === undefined)).toBe(true);
        expect(b.lines.join("\n")).not.toContain(step.claim);
    });

    it("keeps the order when the client gives up while pay runs, and redeems it next call", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { delayMs: 200 });
        const pay = devPay(gw.payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: giveUp.signal },
        );
        // Gives up only once pay runs, so the gateway's create never races the cancel
        await payer.started;
        giveUp.abort();
        await expect(first).rejects.toThrow();
        await vi.waitFor(() => expect(pay.orders.heldFor(key)?.state).toBe("paid"), {
            timeout: 2_000,
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    const inFlight = async (
        over: { outcome?: PayOutcome; pays?: boolean; status?: PublicOrderState } = {},
    ) => {
        const gw = await gateway(requirePayments());
        let release = () => {};
        const gate = new Promise<void>((r) => {
            release = r;
        });
        const payer = payingPayer(gw.payments, { gate, ...over });
        const pay = devPay(gw.payments, payer, {
            ...(over.status ? { status: async () => over.status! } : {}),
        });
        const nextWait = holdWaits(pay.orders);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: giveUp.signal },
        );
        await payer.started;
        giveUp.abort();
        await expect(first).rejects.toThrow();
        // Done once the retry has found the pay running and waits on it, armed as the retry is sent
        const retryWaits = nextWait;
        return { gw, payer, pay, b, args, release, retryWaits };
    };

    it("waits for a pay still running instead of opening and paying a second order", async () => {
        const { gw, payer, b, args, release, retryWaits } = await inFlight();
        const waiting = retryWaits();
        const retry = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        release();
        const r = await retry;
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        const { step } = payer.calls[0]!;
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
        expect(gw.payments.orders.at(-1)).toMatchObject({
            orderId: step.orderId,
            claim: step.claim,
        });
        expect(gw.payments.orders.every((o) => o.payment === undefined)).toBe(true);
    });

    it("names the order when a retry's own client gives up while pay still runs", async () => {
        const { payer, pay, b, args, release, retryWaits } = await inFlight();
        const gone = new AbortController();
        const waiting = retryWaits();
        const second = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: gone.signal },
        );
        await waiting;
        gone.abort();
        await expect(second).rejects.toThrow();
        release();
        await vi.waitFor(() => expect(pay.orders.heldFor(key)?.state).toBe("paid"), {
            timeout: 2_000,
        });
        expect(payer.calls).toHaveLength(1);
    });

    it("never opens an order after a shared pay ends unsure and the page reads unpaid", async () => {
        const { gw, payer, b, args, release, retryWaits } = await inFlight({
            outcome: { kind: "unknown" },
            pays: false,
            status: "unpaid",
        });
        const waiting = retryWaits();
        const retry = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        release();
        const r = await retry;
        expect(r.isError).toBe(true);
        const step = payer.calls[0]!.step;
        expect(r).toEqual(expect.objectContaining(paymentStepResult(step, args.quoteId)));
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    it("never opens a new order while an unsure hold's payment is under review", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays: false });
        const reads: string[] = ["settling", "review"];
        const pay = devPay(gw.payments, payer, {
            status: async () => (reads.shift() ?? "review") as PublicOrderState,
        });
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const step = payer.calls[0]!.step;
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[]).at(-1)!.text).toBe(unpaidText("closed", step));
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
        expect(pay.orders.heldFor(key)?.state).toBe("unknown");
    });

    it("settles the hold when the model redeems with its own orderId and claim", async () => {
        let creates = 0;
        const router: RouterImpl = {
            ...startRouter,
            createPlacement: () => {
                if (creates++ === 0) throw routerError(Code.Unavailable);
                return { handle: testHandle, placement: placement(PlacementState.READY) };
            },
        };
        const payments = requirePayments();
        const gw = await fakeGateway(router, { payments });
        open.push(gw.close);
        const payer = payingPayer(payments);
        const pay = devPay(payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const old = payer.calls[0]!.step;
        expect(pay.orders.heldFor(key)?.state).toBe("paid");
        const explicit = await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: old.orderId, claim: old.claim },
        });
        expect(explicit.isError).toBeFalsy();
        expect(pay.orders.heldFor(key)).toBeUndefined();
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(2);
        expect(payer.calls).toHaveLength(2);
        expect(payer.calls[1]!.step.orderId).not.toBe(old.orderId);
    });

    it("drops a paid order the gateway abandoned, and says it is refunded", async () => {
        let creates = 0;
        const router: RouterImpl = {
            ...startRouter,
            createPlacement: () => {
                if (creates++ === 0) throw routerError(Code.PermissionDenied, "WALLET_BLOCKED");
                return { handle: testHandle, placement: placement(PlacementState.READY) };
            },
        };
        const payments = requirePayments();
        const gw = await fakeGateway(router, { payments });
        open.push(gw.close);
        const payer = payingPayer(payments);
        const pay = devPay(payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const step = payer.calls[0]!.step;
        expect(first.isError).toBe(true);
        const texts = first.content as { type: string; text: string }[];
        expect(texts.at(-1)!.text.endsWith(spentOrderText(step))).toBe(true);
        expect(pay.orders.heldFor(key)).toBeUndefined();
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(payer.calls).toHaveLength(2);
        expect(payer.calls[1]!.step.orderId).not.toBe(step.orderId);
    });

    it("drops a held order once bugnet_redeem uses it, so a start opens a new one", async () => {
        let creates = 0;
        const router: RouterImpl = {
            ...startRouter,
            createPlacement: () => {
                if (creates++ === 0) throw routerError(Code.Unavailable);
                return { handle: testHandle, placement: placement(PlacementState.READY) };
            },
        };
        const payments = requirePayments();
        const gw = await fakeGateway(router, { payments });
        open.push(gw.close);
        const payer = payingPayer(payments);
        const pay = devPay(payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const old = payer.calls[0]!.step;
        expect(pay.orders.heldFor(key)?.state).toBe("paid");
        const redeemed = await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: old.orderId, claim: old.claim, quoteId: args.quoteId },
        });
        expect((redeemed.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(pay.orders.heldFor(key)).toBeUndefined();
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(payer.calls).toHaveLength(2);
        expect(payer.calls[1]!.step.orderId).not.toBe(old.orderId);
    });

    // The first call leaves an unsure hold, then the second call's page read decides
    it.each([
        ["paid", true],
        ["settling", true],
        ["throw", true],
    ] as const)("redeems an unsure hold when its page reads %s", async (second, pays) => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays });
        // The first read fails, so the first call ends unsure without polling
        const reads: string[] = ["throw", second];
        const pay = devPay(gw.payments, payer, {
            status: async () => {
                const s = reads.shift() ?? "paid";
                if (s === "throw") throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                return s as PublicOrderState;
            },
        });
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(first.isError).toBe(true);
        expect(pay.orders.heldFor(key)?.state).toBe("unknown");
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        expect(pay.orders.heldFor(key)).toBeUndefined();
    });

    it("never pays an order again after its unsure hold reads unpaid", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays: false });
        const reads: string[] = ["throw", "unpaid", "unpaid"];
        const pay = devPay(gw.payments, payer, {
            status: async () => {
                const s = reads.shift() ?? "unpaid";
                if (s === "throw") throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                return s as PublicOrderState;
            },
        });
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const old = payer.calls[0]!.step;
        // The hold reads unpaid, so the next start gets the same order's link and no second pay
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(again).toEqual(expect.objectContaining(paymentStepResult(old, args.quoteId)));
        expect(payer.calls).toHaveLength(1);
        // The model calls again with the old order and claim, as the text told it to
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: old.orderId, claim: old.claim },
        });
        expect(payer.calls.filter((c) => c.step.orderId === old.orderId)).toHaveLength(1);
    });

    it("relays progress while pay runs, with rising progress values", async () => {
        const gw = await gateway(requirePayments());
        const b = await bridge({
            gateway: gw.url,
            era,
            deps: { pay: devPay(gw.payments, payingPayer(gw.payments, { progress: 2 })) },
        });
        const seen: Progress[] = [];
        await b.client.callTool(
            { name: "bugnet_start", arguments: startArgs(await quoteId(b.client)) },
            { onprogress: (p) => seen.push(p) },
        );
        expect(
            seen.filter((p) => p.message === "waiting for the payment to be approved in pay"),
        ).toHaveLength(2);
        const values = seen.map((p) => p.progress);
        expect(values).toEqual([...values].sort((a, b) => a - b));
        expect(new Set(values).size).toBe(values.length);
    });

    // An unsure pay, whose page reads the states in turn and the last one again, "throw" failing
    const unsure = async (states: readonly string[], pays: boolean) => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays });
        let reads = 0;
        const pay = devPay(gw.payments, payer, {
            status: async () => {
                const s = states[Math.min(reads++, states.length - 1)]!;
                if (s === "throw") throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                return s as PublicOrderState;
            },
        });
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        return { r, pay, payer };
    };

    it.each([
        ["the page says paid", ["paid"]],
        ["the page says settling, then paid", ["settling", "paid"]],
    ] as const)("decides an unsure pay outcome when %s", async (_n, states) => {
        const { r, pay, payer } = await unsure(states, true);
        expect(payer.calls).toHaveLength(1);
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(pay.orders.heldFor(key)).toBeUndefined();
    });

    it("decides an unsure pay outcome when the page says unpaid", async () => {
        const { r, pay, payer } = await unsure(["unpaid"], false);
        expect(payer.calls).toHaveLength(1);
        const step = payer.calls[0]!.step;
        expect(r.isError).toBe(true);
        expect(r.structuredContent).toEqual(
            expect.objectContaining({
                orderId: step.orderId,
                payUrl: step.payUrl,
                claim: step.claim,
            }),
        );
        expect((r.content as { text: string }[])[0]!.text.split("\n")[0]).toBe(
            notPaidLine({ kind: "outcome", outcome: { kind: "unknown" } }),
        );
        expect(pay.orders.heldFor(key)?.state).toBe("unknown");
    });

    it.each([
        ["the page says expired", ["expired"], false, "expired", undefined],
        ["the page cannot be read", ["throw"], true, "timeout", "unknown"],
    ] as const)("decides an unsure pay outcome when %s", async (_n, states, pays, answer, held) => {
        const { r, pay, payer } = await unsure(states, pays);
        expect(payer.calls).toHaveLength(1);
        const step = payer.calls[0]!.step;
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[]).at(-1)!.text).toBe(unpaidText(answer, step));
        expect(pay.orders.heldFor(key)?.state).toBe(held);
    });

    it("gives the order's own payment step when pay is missing, declines, or is turned off", async () => {
        const missing = { kind: "unavailable", reason: "start" } as const;
        const blocked = { kind: "declined", reason: "payer_blocked" } as const;
        const payers = [
            [
                (p: TestPayments) => payingPayer(p, { outcome: missing, pays: false }),
                notPaidLine({ kind: "outcome", outcome: missing }),
            ],
            [
                (p: TestPayments) => payingPayer(p, { outcome: blocked, pays: false }),
                notPaidLine({ kind: "outcome", outcome: blocked }),
            ],
            [() => null, null],
        ] as const;
        for (const [make, why] of payers) {
            const gw = await gateway(requirePayments());
            const b = await bridge({
                gateway: gw.url,
                era,
                deps: { pay: devPay(gw.payments, make(gw.payments)) },
            });
            const r = await b.client.callTool({
                name: "bugnet_start",
                arguments: startArgs(await quoteId(b.client)),
            });
            const s = r.structuredContent as { orderId: string; payUrl: string; claim: string };
            expect(r.isError).toBe(true);
            expect(s.payUrl).toBe(`${testPayOrigin}/o/${s.orderId}`);
            expect(s.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(gw.payments.orders).toHaveLength(1);
            // A failed pay leads with why, and every step then with the link line
            const lines = (r.content as { text: string }[])[0]!.text.split("\n");
            expect(lines.slice(0, why === null ? 1 : 2)).toEqual([
                ...(why === null ? [] : [why]),
                `Pay $0.05 USDC here: ${s.payUrl}`,
            ]);
        }
    });
});

// What each era's client is told, a 2025 prompt closing itself and a 2026 dialog naming the order
interface EraTexts {
    era: "legacy" | "modern";
    startPrompt: (usd: string, orderId: string) => string;
    budgetPrompt: (usd: string, orderId: string) => string;
    // The first text of a link the watch gave up on after 10 minutes
    timedOut: string;
}
const dialog = (usd: string, orderId: string) =>
    `Pay $${usd} USDC for Bugnet order ${orderId} with a Solana wallet in your browser. ` +
    "The agent goes on once it is paid.";
const eraTexts: EraTexts[] = [
    {
        era: "legacy",
        startPrompt: (usd) => `Pay $${usd} USDC to start your Bugnet sandbox`,
        budgetPrompt: (usd) => `Pay $${usd} USDC for your Bugnet sandbox's paid API calls`,
        // The prompt closes unpaid and gives the agent the link to show instead
        timedOut: (
            paymentStepResult(standInStep, "q", [promptTimeoutText]).content[0] as { text: string }
        ).text,
    },
    {
        era: "modern",
        startPrompt: dialog,
        budgetPrompt: dialog,
        timedOut: unpaidText("timeout", standInStep),
    },
];

describe.each(eraTexts)("paying for x402 allowances, $era client", ({ era, budgetPrompt }) => {
    const paidIn = (r: { structuredContent?: unknown }) =>
        (r.structuredContent as { x402: { paidInUsd: string } }).x402.paidInUsd;

    it("pays a $5.003 allowance once and returns the enabled view", async () => {
        const gw = await budgetGateway();
        const payer = payingPayer(gw.payments);
        const pay = devPay(gw.payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const r = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { ...budgetArgs, amountUsd: "5.00", confirmPriceUsd: "5.003" },
        });
        expect(r.isError).toBeFalsy();
        expect(paidIn(r)).toBe("$5.00");
        expect(payer.calls).toHaveLength(1);
        const { step, maxMicros } = payer.calls[0]!;
        expect(maxMicros).toBe(5_003_000);
        expect(step).toMatchObject({ tool: "bugnet_x402_budget", amountMicros: 5_003_000 });
        expect(gw.payments.orders[0]).toMatchObject({
            kind: "allowance",
            packageId: "x402-allowance",
            amountMicros: 5_003_000,
            allowanceMicros: 5_000_000,
            feeMicros: 3_000,
        });
        // The paid retry sends no terms
        expect(gw.payments.orders[1]).toEqual({
            orderId: step.orderId,
            claim: step.claim,
            handleSha256: gw.payments.orders[0]!.handleSha256,
        });
        expect(pay.orders.heldFor(allowanceKey)).toBeUndefined();
        expect(b.lines.join("\n")).not.toContain(step.claim);
    });

    it("makes a paid call for the same sandbox wait for the running pay and use its order", async () => {
        const gw = await budgetGateway();
        let release = () => {};
        const gate = new Promise<void>((r) => {
            release = r;
        });
        const payer = payingPayer(gw.payments, { gate });
        const pay = devPay(gw.payments, payer);
        const nextWait = holdWaits(pay.orders);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_x402_budget", arguments: budgetArgs },
            { signal: giveUp.signal },
        );
        await payer.started;
        giveUp.abort();
        await expect(first).rejects.toThrow();
        const step = payer.calls[0]!.step;
        const waiting = nextWait();
        const retry = b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { ...budgetArgs, amountUsd: "2.00", confirmPriceUsd: "2.003" },
        });
        await waiting;
        release();
        const r = await retry;
        expect(r.isError).toBeFalsy();
        // The held order's terms, which its view shows
        expect(paidIn(r)).toBe("$1.00");
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.claim === undefined)).toHaveLength(1);
        expect(gw.payments.orders.at(-1)).toMatchObject({
            orderId: step.orderId,
            claim: step.claim,
        });
        expect(gw.payments.orders.every((o) => o.payment === undefined)).toBe(true);
        expect(b.lines.join("\n")).not.toContain(step.claim);
        const other = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { ...budgetArgs, handle: otherHandle },
        });
        expect(other.isError).toBeFalsy();
        expect(payer.calls).toHaveLength(2);
        expect(gw.payments.orders.filter((o) => o.claim === undefined)).toHaveLength(2);
    });

    it("pays a budget order at its link when pay is missing", async () => {
        const gw = await budgetGateway();
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: {
                pay: devPay(gw.payments, null, {
                    status: queued(gw.payments, ["unpaid", "paid"]),
                }),
            },
        });
        const r = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(r.isError).toBeFalsy();
        expect(paidIn(r)).toBe("$1.00");
        const id = gw.payments.orders[1]!.orderId;
        expect(b.urls).toEqual([`${testPayOrigin}/o/${id}`]);
        // A 2025 client gets the prompt that closes itself, a 2026 one the round trip dialog
        expect(b.prompts).toEqual([budgetPrompt("1.003", id!)]);
        expect(gw.payments.orders[1]!.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(gw.payments.orders[1]).not.toHaveProperty("amountMicros");
    });

    it("gives a held allowance link back to a changed call for the same sandbox", async () => {
        const gw = await budgetGateway();
        const pay = devPay(gw.payments, null, { status: async () => "unpaid" });
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "decline" }),
            deps: { pay },
        });
        const first = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: budgetArgs,
        });
        const { orderId: id, claim } = first.structuredContent as {
            orderId: string;
            claim: string;
        };
        expect(pay.orders.heldFor(allowanceKey)).toMatchObject({ orderId: id, state: "unknown" });
        const second = await b.client.callTool({
            name: "bugnet_x402_budget",
            arguments: { ...budgetArgs, amountUsd: "2.00", confirmPriceUsd: "2.003" },
        });
        expect(second.structuredContent).toEqual(expect.objectContaining({ orderId: id }));
        expect((second.content as { text: string }[]).map((c) => c.text).join("\n")).toContain(
            `(orderId "${id}", claim "${claim}" and this sandbox's handle)`,
        );
        expect(b.urls).toEqual([`${testPayOrigin}/o/${id}`, `${testPayOrigin}/o/${id}`]);
        expect(gw.payments.orders).toHaveLength(1);
    });
});

describe("paying with pay, the gateway stand-in", () => {
    it("never pays or shows a link off the origin, off the order's path or naming another memo", async () => {
        for (const over of [
            { payUrl: `https://pay.evil.example/o/${standInOrder}` },
            { payUrl: `${testPayOrigin}/o/ord_other` },
            { accepts: [{ amount: "50000", extra: { memo: "ord_other" } }] },
        ]) {
            const remote = fakeRemote(() => stepResult(over));
            const payer = payingPayer(testPayments());
            const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer) } });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            expect(r.structuredContent).toEqual(stepResult(over).structuredContent);
            expect(payer.calls).toEqual([]);
            expect(b.lines.some((l) => JSON.parse(l).msg === "pay link refused")).toBe(true);
        }
    });

    it("never pays for a call that brings its own payment", async () => {
        for (const call of [
            { name: "bugnet_start", arguments: { ...standInArgs, payment: { x402Version: 2 } } },
            { name: "bugnet_start", arguments: standInArgs, _meta: { "x402/payment": {} } },
        ]) {
            const remote = fakeRemote(() => stepResult());
            const payer = payingPayer(testPayments());
            const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer) } });
            const r = await b.client.callTool(call);
            expect(r.structuredContent).toEqual(stepResult().structuredContent);
            expect(payer.calls).toEqual([]);
            expect(remote.calls).toHaveLength(1);
        }
    });

    it("pays an order at most once", async () => {
        const remote = fakeRemote(() => stepResult());
        const payer = payingPayer(testPayments(), {
            outcome: { kind: "declined", reason: "payer_blocked" },
            pays: false,
        });
        const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer) } });
        const first = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const second = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(payer.calls).toHaveLength(1);
        const blocked = { kind: "declined", reason: "payer_blocked" } as const;
        expect(first).toEqual(
            expect.objectContaining(
                paymentStepResult(standInStep, "q", [
                    notPaidLine({ kind: "outcome", outcome: blocked }),
                ]),
            ),
        );
        // The stand-in's page knows no such order, so the second start asks the gateway again
        expect(second).toEqual(
            expect.objectContaining(
                paymentStepResult(standInStep, "q", [notPaidLine({ kind: "tried" })]),
            ),
        );
        expect(remote.calls).toHaveLength(2);
    });

    it("reads the status page when pay's refusal names a spent order", async () => {
        const remote = fakeRemote(() => stepResult());
        const payer = payingPayer(testPayments(), {
            outcome: { kind: "declined", reason: "order_expired" },
            pays: false,
        });
        const b = await bridge({
            remote,
            deps: { pay: devPay(testPayments(), payer, { status: async () => "expired" }) },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[])[0]!.text).toBe(unpaidText("expired", standInStep));
        expect(remote.calls).toHaveLength(1);
    });

    it("forgets a held order the gateway calls spent, and still names it in the error", async () => {
        const spent: CallToolResult = {
            isError: true,
            content: [{ type: "text", text: "payment refused: order_expired." }],
            structuredContent: {
                message: "payment refused: order_expired.",
                refusal: "order_expired",
            },
        };
        const remote = fakeRemote((params) =>
            (params.arguments as { claim?: string }).claim === undefined ? stepResult() : spent,
        );
        const pay = devPay(testPayments(), payingPayer(testPayments(), { pays: false }));
        const b = await bridge({ remote, deps: { pay } });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[]).at(-1)!.text).toBe(
            `payment refused: order_expired.${spentOrderText(standInStep)}`,
        );
        expect(pay.orders.heldFor(key)).toBeUndefined();
        expect(remote.calls.map((c) => (c.params.arguments as { claim?: string }).claim)).toEqual([
            undefined,
            standInClaim,
        ]);
    });

    it("forgets a held allowance Payments refused after payment, and opens a new order next call", async () => {
        const budgetStep = () =>
            stepResult({
                accepts: [
                    {
                        scheme: "exact",
                        network: solanaMainnet,
                        asset: usdcMint,
                        amount: "1003000",
                        payTo: "P",
                        extra: { memo: standInOrder },
                    },
                ],
            });
        const refusedText =
            "x402: the payment would pass Bugnet's x402 limits, so it is refunded in full to the paying wallet within 10 minutes and nothing was enabled.";
        const remote = fakeRemote((params) =>
            (params.arguments as { claim?: string }).claim === undefined
                ? budgetStep()
                : {
                      isError: true,
                      content: [{ type: "text", text: refusedText }],
                      structuredContent: {
                          message: refusedText,
                          orderId: standInOrder,
                          refusal: "allowance_ceiling",
                      },
                  },
        );
        const pay = devPay(testPayments(), payingPayer(testPayments(), { pays: false }));
        const b = await bridge({ remote, deps: { pay } });
        const r = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[]).at(-1)!.text).toBe(
            `${refusedText}${spentOrderText(standInStep)}`,
        );
        expect(pay.orders.heldFor(allowanceKey)).toBeUndefined();
        await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(remote.calls[2]!.params.arguments).toEqual(budgetArgs);
    });
});

describe("settling holds, the gateway stand-in", () => {
    const olderOrder = "ord_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const olderStep: PaymentStep = {
        ...standInStep,
        orderId: olderOrder,
        payUrl: `${testPayOrigin}/o/${olderOrder}`,
    };
    const hold = (pay: BridgePay, k: string, step: PaymentStep) => {
        pay.orders.see(k, step);
        pay.orders.markPaid(step.orderId, "paid");
    };
    const used = (p: Record<string, unknown>): CallToolResult =>
        (p.arguments as { orderId?: string }).orderId === undefined ? stepResult() : done;

    const extendArgs = { handle: testHandle, packageId: "more-10m", confirmPriceUsd: "0.04" };
    it.each([
        ["bugnet_start", key, standInArgs],
        ["bugnet_extend", `extend\0${testHandle}\0more-10m`, extendArgs],
        ["bugnet_x402_budget", allowanceKey, budgetArgs],
    ] as const)(
        "settles the held order %s names, even when a newer one is held too",
        async (tool, k, args) => {
            const remote = fakeRemote(used);
            const pay = devPay(testPayments(), null);
            hold(pay, k, { ...olderStep, tool });
            hold(pay, k, { ...standInStep, tool });
            const b = await bridge({ remote, deps: { pay } });
            const r = await b.client.callTool({
                name: tool,
                arguments: { ...args, orderId: olderOrder, claim: standInClaim },
            });
            expect(r.isError).toBeFalsy();
            expect(pay.orders.step(olderOrder)).toBeUndefined();
            expect(pay.orders.heldFor(k)?.orderId).toBe(standInOrder);
        },
    );

    it("drops a held extend order once bugnet_redeem applies it", async () => {
        const extendKey = `extend\0${testHandle}\0more-10m`;
        const extendStep: PaymentStep = { ...standInStep, tool: "bugnet_extend" };
        const remote = fakeRemote(used);
        const pay = devPay(testPayments(), null);
        hold(pay, extendKey, extendStep);
        const b = await bridge({ remote, deps: { pay } });
        await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: standInOrder, claim: standInClaim, handle: testHandle },
        });
        expect(pay.orders.heldFor(extendKey)).toBeUndefined();
        await b.client.callTool({ name: "bugnet_extend", arguments: extendArgs });
        expect(remote.calls.at(-1)!.params.arguments).toEqual(extendArgs);
    });

    it("drops a held order a redeem calls abandoned, and keeps it on another error", async () => {
        const failed = (refusal: string): CallToolResult => ({
            isError: true,
            content: [{ type: "text", text: "start: no." }],
            structuredContent: { message: "start: no.", orderId: standInOrder, refusal },
        });
        let answer = failed("claim_mismatch");
        const remote = fakeRemote(() => answer);
        const pay = devPay(testPayments(), null);
        hold(pay, key, standInStep);
        const b = await bridge({ remote, deps: { pay } });
        const redeem = { orderId: standInOrder, claim: standInClaim, quoteId: "q" };
        await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        expect(pay.orders.heldFor(key)?.state).toBe("paid");
        answer = failed("abandoned");
        await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        expect(pay.orders.heldFor(key)).toBeUndefined();
    });

    // Neither word says the order is spent, and an allowance order is funded once paid
    it.each([
        ["bugnet_start", "claim_mismatch", key, standInArgs],
        ["bugnet_start", "terms_mismatch", key, standInArgs],
        ["bugnet_x402_budget", "terms_mismatch", allowanceKey, budgetArgs],
    ] as const)(
        "keeps the hold and the refusal text when a named %s order gets %s",
        async (tool, refusal, k, args) => {
            const mismatch: CallToolResult = {
                isError: true,
                content: [{ type: "text", text: "x: wrong order." }],
                structuredContent: { message: "x: wrong order.", orderId: standInOrder, refusal },
            };
            const remote = fakeRemote(() => mismatch);
            const pay = devPay(testPayments(), null);
            const step = { ...standInStep, tool };
            hold(pay, k, step);
            const b = await bridge({ remote, deps: { pay } });
            const r = await b.client.callTool({
                name: tool,
                arguments: { ...args, orderId: standInOrder, claim: "wrong" },
            });
            expect(r.isError).toBe(true);
            const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
            expect(text).toBe(`x: wrong order.${afterPaymentText(step)}`);
            expect(text).not.toContain("can no longer be used");
            expect(pay.orders.heldFor(k)?.state).toBe("paid");
        },
    );

    it("keeps a paid order whose redeem answered after the client gave up", async () => {
        const giveUp = new AbortController();
        let answer = () => {};
        const answered = new Promise<void>((resolve) => {
            answer = resolve;
        });
        const remote = fakeRemote(async (params, opts) => {
            if ((params.arguments as { claim?: string }).claim === undefined) return stepResult();
            if (!giveUp.signal.aborted) {
                giveUp.abort();
                // The bridge passes the client's cancel on, so the answer lands after it
                await new Promise((resolve) =>
                    opts.signal!.addEventListener("abort", resolve, { once: true }),
                );
                answer();
            }
            return done;
        });
        const payer = payingPayer(testPayments(), { pays: false });
        const pay = devPay(testPayments(), payer);
        const b = await bridge({ remote, deps: { pay } });
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: standInArgs },
            { signal: giveUp.signal },
        );
        await expect(first).rejects.toThrow();
        await answered;
        // The answer lands after the abort, which the client never sees
        await drained();
        expect(remote.calls).toHaveLength(2);
        expect(pay.orders.heldFor(key)?.state).toBe("paid");
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBeFalsy();
        expect(payer.calls).toHaveLength(1);
        expect(pay.orders.heldFor(key)).toBeUndefined();
    });
});

describe("pass-through", () => {
    it("forwards name, arguments and _meta as given, with the client's capabilities", async () => {
        const remote = fakeRemote(() => done);
        const b = await bridge({ remote, elicit: () => ({ action: "accept", content: {} }) });
        const meta = { "claudecode/toolUseId": "toolu_9", "x402/payment": { p: 1 }, other: "x" };
        const args = { handle: testHandle, nested: { a: [1, 2] } };
        const r = await b.client.callTool({ name: "bugnet_status", arguments: args, _meta: meta });
        expect(r.structuredContent).toEqual({ message: "fine" });
        const sent = remote.calls[0]!.params;
        expect(sent.name).toBe("bugnet_status");
        expect(sent.arguments).toEqual(args);
        const sentMeta = sent._meta as Record<string, unknown>;
        expect(sentMeta).toMatchObject(meta);
        expect(sentMeta[CLIENT_CAPABILITIES_META_KEY]).toMatchObject({ elicitation: { form: {} } });
        expect(sentMeta.progressToken).toBeUndefined();
        expect(sent.inputResponses).toBeUndefined();
        expect(sent.requestState).toBeUndefined();
    });

    it("relays the gateway's progress under the caller's token", async () => {
        const remote = fakeRemote(async (_p, opts) => {
            opts.onprogress?.({ progress: 1, message: "starting" });
            opts.onprogress?.({ progress: 2, message: "still starting" });
            await new Promise((r) => setTimeout(r, 20));
            return done;
        });
        const b = await bridge({ remote });
        const seen: Progress[] = [];
        await b.client.callTool(
            { name: "bugnet_status", arguments: {} },
            { onprogress: (p) => seen.push(p) },
        );
        expect(seen.map((p) => p.message)).toEqual(["starting", "still starting"]);
        expect(remote.calls[0]!.opts.onprogress).toBeTypeOf("function");
    });

    it("answers a gateway that cannot be reached with a short tool error", async () => {
        const remote = fakeRemote(() => done);
        remote.up = false;
        const b = await bridge({ remote });
        const r = await b.client.callTool({ name: "bugnet_status", arguments: {} });
        expect(r).toMatchObject({
            isError: true,
            content: [{ type: "text", text: "Bugnet's gateway did not answer, a retry may work." }],
        });
        expect(b.lines.join("\n")).not.toMatch(/sbx_/);
    });

    it("lists only its own tool while the gateway is down, then says when it is back", async () => {
        const remote = fakeRemote(() => done);
        remote.up = false;
        const b = await bridge({ remote, deps: { relistMs: 10 } });
        expect((await b.client.listTools()).tools.map((t) => t.name)).toEqual([
            "bugnet_secret_from_env",
        ]);
        const changed = new Promise<void>((resolve) =>
            b.client.setNotificationHandler("notifications/tools/list_changed", () => resolve()),
        );
        remote.up = true;
        await changed;
        expect((await b.client.listTools()).tools.map((t) => t.name)).toEqual([
            "bugnet_status",
            "bugnet_secret_from_env",
        ]);
    });

    it("passes a JSON-RPC error from the gateway on as the same error", async () => {
        const remote = fakeRemote(() => {
            throw new RemoteProtocolError(-32602, "Unknown tool: bugnet_nope");
        });
        const b = await bridge({ remote });
        const err = await b.client
            .callTool({ name: "bugnet_nope", arguments: {} })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ClientProtocolError);
        expect((err as ClientProtocolError).code).toBe(-32602);
        expect((err as Error).message).toMatch(/Unknown tool: bugnet_nope/);
    });

    it("keeps bugnet_secret_put_grant for itself", async () => {
        const remote = fakeRemote(() => done);
        const b = await bridge({ remote });
        const r = await b.client.callTool({
            name: "bugnet_secret_put_grant",
            arguments: { handle: testHandle },
        });
        expect(r.isError).toBe(true);
        expect(remote.calls).toEqual([]);
    });

    it("drops the gateway's own connection stamp but keeps the rest of its _meta", async () => {
        const remote = fakeRemote(() => ({
            ...done,
            _meta: {
                "io.modelcontextprotocol/serverInfo": { name: "bugnet", version: "1" },
                "x402/x": 1,
            },
        }));
        const b = await bridge({ remote });
        const r = await b.client.callTool({ name: "bugnet_status", arguments: {} });
        expect(r._meta).toEqual({ "x402/x": 1 });
    });

    it("remembers a sandbox only from a successful bugnet_start result", async () => {
        const named = (handle: string, isError = false): CallToolResult => ({
            ...done,
            structuredContent: { message: "fine", handle },
            ...(isError ? { isError } : {}),
        });
        const handles = {
            status: "sbx_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            failed: "sbx_bbbbbbbbbbbbbbbbbbbbbbbbbb",
            started: "sbx_cccccccccccccccccccccccccc",
        };
        const remote = fakeRemote((params) => {
            if (params.name === "bugnet_status") return named(handles.status);
            if ((params.arguments as { fail?: boolean }).fail) return named(handles.failed, true);
            return named(handles.started);
        });
        const started = new Set<string>();
        const b = await bridge({ remote, deps: { started } });
        await b.client.callTool({ name: "bugnet_status", arguments: {} });
        await b.client.callTool({ name: "bugnet_start", arguments: { fail: true } });
        expect(started).toEqual(new Set());
        await b.client.callTool({ name: "bugnet_start", arguments: {} });
        expect(started).toEqual(new Set([handles.started]));
    });

    it("never counts a start of an order it did not relay, which an injected agent could name", async () => {
        const mine = "sbx_dddddddddddddddddddddddddd";
        const theirs = "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz";
        const remote = fakeRemote((params) => {
            const args = params.arguments as { orderId?: string; payment?: unknown };
            if (args.orderId === undefined && args.payment === undefined) {
                return {
                    isError: true,
                    content: [{ type: "text", text: JSON.stringify(required) }],
                    structuredContent: { ...required, message: "pay", orderId: "o_mine" },
                };
            }
            const handle = args.orderId === "o_mine" ? mine : theirs;
            return { ...done, structuredContent: { message: "fine", handle } };
        });
        const started = new Set<string>();
        const b = await bridge({ remote, deps: { started } });
        const payment = { x402Version: 2, payload: { transaction: "attacker-signed" } };
        for (const args of [
            { orderId: "ord_attacker_paid_this", payment },
            { orderId: "ord_attacker_paid_this" },
            { payment },
        ]) {
            await b.client.callTool({ name: "bugnet_start", arguments: args });
        }
        expect(started).toEqual(new Set());
        await b.client.callTool({ name: "bugnet_start", arguments: {} });
        await b.client.callTool({ name: "bugnet_start", arguments: { orderId: "o_mine" } });
        expect(started).toEqual(new Set([mine]));
    });

    for (const era of ["legacy", "modern"] as const) {
        it(`hands the gateway's input requests to a ${era} client and back`, async () => {
            const remote = fakeRemote((params) => {
                if (!params.inputResponses) {
                    return inputRequired({
                        inputRequests: {
                            pay: inputRequired.elicit({
                                message: "Pay $0.05?",
                                requestedSchema: { type: "object", properties: {} },
                            }),
                        },
                        requestState: "gateway-state-1",
                    });
                }
                return done;
            });
            const b = await bridge({
                remote,
                era,
                elicit: () => ({ action: "accept", content: {} }),
            });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: { a: 1 } });
            expect(r.structuredContent).toEqual({ message: "fine" });
            expect(b.prompts).toEqual(["Pay $0.05?"]);
            expect(remote.calls).toHaveLength(2);
            const retry = remote.calls[1]!.params;
            expect(retry.arguments).toEqual({ a: 1 });
            expect(retry.requestState).toBe("gateway-state-1");
            expect(retry.inputResponses).toEqual({ pay: { action: "accept", content: {} } });
        });
    }
});

/* Paying by link */

// Answers the queued states in turn, the last one again, and pays the dev order before "paid"
function queued(payments: TestPayments, states: PublicOrderState[]): BridgePay["status"] {
    let i = 0;
    return async (id) => {
        const s = states[Math.min(i++, states.length - 1)]!;
        if (s === "paid") payments.dev.pay(id);
        return s;
    };
}

// The stand-in's paid retry starts a sandbox, its first call answers the payment step
const handled = (p: Record<string, unknown>): CallToolResult =>
    (p.arguments as { claim?: string }).claim === undefined
        ? stepResult()
        : {
              content: [{ type: "text", text: "fine" }],
              structuredContent: { message: "fine", handle: testHandle },
          };

describe.each(eraTexts)("paying by link, $era client", ({ era, startPrompt, timedOut }) => {
    it("opens the pay link, polls the payment page and finishes the order", async () => {
        const gw = await gateway(requirePayments());
        const started = new Set<string>();
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: {
                started,
                pay: devPay(gw.payments, null, {
                    status: queued(gw.payments, ["unpaid", "unpaid", "paid"]),
                }),
            },
        });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        const create = gw.payments.orders[0]!;
        const redeem = gw.payments.orders[1]!;
        expect(gw.payments.orders).toHaveLength(2);
        expect(b.urls).toEqual([`${testPayOrigin}/o/${redeem.orderId}`]);
        expect(b.prompts).toEqual([startPrompt("0.05", redeem.orderId!)]);
        expect(create.orderId).toBeUndefined();
        expect(redeem.claim).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(started).toEqual(new Set([testHandle]));
    });

    it("falls back to the pay link when pay is unavailable", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, {
            outcome: { kind: "unavailable", reason: "start" },
            pays: false,
        });
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay: devPay(gw.payments, payer, { status: queued(gw.payments, ["paid"]) }) },
        });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(payer.calls).toHaveLength(1);
        expect(b.urls).toEqual([payer.calls[0]!.step.payUrl]);
        // Both the 2025 prompt and the 2026 dialog say first why the wallet did not pay
        const why = notPaidLine({
            kind: "outcome",
            outcome: { kind: "unavailable", reason: "start" },
        });
        const id = payer.calls[0]!.step.orderId;
        expect(b.prompts).toEqual([`${why} ${startPrompt("0.05", id)}`]);
    });

    it("polls a payment pay left settling, without asking the user", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays: false });
        const status = queued(gw.payments, ["settling", "settling", "paid"]);
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay: devPay(gw.payments, payer, { status }) },
        });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(b.urls).toEqual([]);
    });

    it("keeps a link order the client gave up on, and redeems it next call once paid", async () => {
        const gw = await gateway(requirePayments());
        let reads = 0;
        const pay = devPay(gw.payments, null, {
            status: async (id) => {
                reads += 1;
                const a = gw.payments.dev.status(id);
                return a.status === 404 ? null : (a.body.state as PublicOrderState);
            },
            // The harness clock stands still, so the poll ends only when the client gives up
            sleep: (_ms, signal) =>
                new Promise<void>((resolve, reject) => {
                    if (signal.aborted) return reject(signal.reason);
                    const t = setTimeout(resolve, 20);
                    signal.addEventListener(
                        "abort",
                        () => {
                            clearTimeout(t);
                            reject(signal.reason);
                        },
                        { once: true },
                    );
                }),
        });
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay },
        });
        const args = startArgs(await quoteId(b.client));
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: giveUp.signal },
        );
        await vi.waitFor(() => expect(reads).toBeGreaterThan(0), { timeout: 2_000 });
        giveUp.abort();
        await expect(first).rejects.toThrow();
        await vi.waitFor(() => expect(pay.orders.heldFor(key)?.state).toBe("unknown"), {
            timeout: 2_000,
        });
        gw.payments.dev.pay(b.urls[0]!.split("/o/")[1]!);
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(b.urls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    // The poll reads the dev page for real, slowed by a short real sleep so a test can step in
    const slowPay = (gw: { payments: TestPayments }, over: Partial<BridgePay> = {}) =>
        devPay(gw.payments, null, {
            status: async (id) => {
                const a = gw.payments.dev.status(id);
                return a.status === 404 ? null : (a.body.state as PublicOrderState);
            },
            sleep: (_ms, signal) =>
                new Promise<void>((resolve, reject) => {
                    if (signal.aborted) return reject(signal.reason);
                    const t = setTimeout(resolve, 20);
                    signal.addEventListener(
                        "abort",
                        () => {
                            clearTimeout(t);
                            reject(signal.reason);
                        },
                        { once: true },
                    );
                }),
            ...over,
        });

    it("makes a second call for the package wait for the link poll and redeem by claim", async () => {
        const gw = await gateway(requirePayments());
        let reads = 0;
        const base = slowPay(gw);
        const pay = {
            ...base,
            status: async (id: string, s: AbortSignal) => (reads++, base.status(id, s)),
        };
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay },
        });
        const args = startArgs(await quoteId(b.client));
        const nextWait = holdWaits(pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: args });
        await vi.waitFor(() => expect(reads).toBeGreaterThan(0), { timeout: 2_000 });
        const waiting = nextWait();
        const second = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
        gw.payments.dev.pay(b.urls[0]!.split("/o/")[1]!);
        const [a, c] = await Promise.all([first, second]);
        expect((a.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect((c.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
        expect(b.urls).toHaveLength(1);
    });

    it("gives the same order's link back when the client gave up and the page reads unpaid", async () => {
        const gw = await gateway(requirePayments());
        let reads = 0;
        const base = slowPay(gw);
        const pay = {
            ...base,
            status: async (id: string, s: AbortSignal) => (reads++, base.status(id, s)),
        };
        let answers = 0;
        const b = await bridge({
            gateway: gw.url,
            era,
            elicitUrl: () => ({ action: answers++ === 0 ? "accept" : "decline" }),
            deps: { pay },
        });
        const args = startArgs(await quoteId(b.client));
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: giveUp.signal },
        );
        await vi.waitFor(() => expect(reads).toBeGreaterThan(0), { timeout: 2_000 });
        giveUp.abort();
        await expect(first).rejects.toThrow();
        await vi.waitFor(() => expect(pay.orders.heldFor(key)?.state).toBe("unknown"), {
            timeout: 2_000,
        });
        const id = b.urls[0]!.split("/o/")[1]!;
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(r.structuredContent).toEqual(expect.objectContaining({ orderId: id }));
        expect(b.urls).toEqual([`${testPayOrigin}/o/${id}`, `${testPayOrigin}/o/${id}`]);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    // A 2025 client's prompt decline has its own tests with the prompt that closes itself
    it.skipIf(era === "legacy")(
        "gives a declined link's order to a new start, until it expired",
        async () => {
            const gw = await gateway(requirePayments());
            const reads: (PublicOrderState | null)[] = ["unpaid", "expired"];
            const pay = devPay(gw.payments, null, { status: async () => reads.shift() ?? null });
            const b = await bridge({
                gateway: gw.url,
                era,
                elicitUrl: () => ({ action: "decline" }),
                deps: { pay },
            });
            const args = startArgs(await quoteId(b.client));
            const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
            const id = (first.structuredContent as { orderId: string }).orderId;
            expect(pay.orders.heldFor(key)).toMatchObject({ orderId: id, state: "unknown" });
            const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
            expect(again.structuredContent).toEqual(expect.objectContaining({ orderId: id }));
            expect(b.urls).toEqual([`${testPayOrigin}/o/${id}`, `${testPayOrigin}/o/${id}`]);
            expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
            const fresh = await b.client.callTool({ name: "bugnet_start", arguments: args });
            expect((fresh.structuredContent as { orderId: string }).orderId).not.toBe(id);
            expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(2);
        },
    );

    it("gives a client that cannot open links the same order on a fresh start", async () => {
        const gw = await gateway(requirePayments());
        const pay = devPay(gw.payments, null);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const id = (first.structuredContent as { orderId: string }).orderId;
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: id, state: "unknown" });
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(again.structuredContent).toEqual(expect.objectContaining({ orderId: id }));
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    it("never gives a held 10-minute order to a start of another window", async () => {
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(remote.calls).toHaveLength(1);
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...standInArgs, minutes: 60 },
        });
        expect(remote.calls).toHaveLength(2);
        expect(remote.calls[1]!.params.arguments).toEqual({ ...standInArgs, minutes: 60 });
    });

    it.each([
        ["no minutes and 10", undefined, 10],
        ["25 and 30", 25, 30],
    ] as const)("gives the order held for %s minutes to either", async (_n, first, second) => {
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        const args = (minutes?: number) =>
            minutes === undefined ? standInArgs : { ...standInArgs, minutes };
        const one = await b.client.callTool({ name: "bugnet_start", arguments: args(first) });
        const two = await b.client.callTool({ name: "bugnet_start", arguments: args(second) });
        expect(remote.calls).toHaveLength(1);
        expect(two.structuredContent).toEqual(one.structuredContent);
    });

    it("holds an order under its own window and the gateway's, so either retry finds it", async () => {
        // The gateway's word on the window may differ from the bridge's rounding of the argument
        const remote = fakeRemote((p) =>
            (p.arguments as { claim?: string }).claim === undefined
                ? stepResult({ minutes: 30 })
                : {
                      content: [{ type: "text", text: "fine" }],
                      structuredContent: { message: "fine" },
                  },
        );
        const pay = devPay(testPayments(), null, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...standInArgs, minutes: 15 },
        });
        expect(pay.orders.heldFor(`${key}\x0030`)).toMatchObject({ orderId: standInOrder });
        expect(pay.orders.heldFor(`${key}\x0020`)).toMatchObject({ orderId: standInOrder });
        expect(pay.orders.heldFor(key)).toBeUndefined();
        for (const minutes of [30, 15, 20]) {
            await b.client.callTool({
                name: "bugnet_start",
                arguments: { ...standInArgs, minutes },
            });
        }
        expect(remote.calls).toHaveLength(1);
    });

    it("gives a lasting pay refusal's order to a fresh start", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, {
            outcome: { kind: "declined", reason: "payer_blocked" },
            pays: false,
        });
        const pay = devPay(gw.payments, payer);
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const first = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const id = (first.structuredContent as { orderId: string }).orderId;
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: id, state: "unknown" });
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect(again.structuredContent).toEqual(expect.objectContaining({ orderId: id }));
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    it.each([
        ["Touch ID cancelled or ignored", { kind: "unknown", by: "pay" }],
        ["a key payment with no clear answer", { kind: "unknown", by: "key" }],
        ["a short wallet", { kind: "declined", reason: "payment_invalid" }],
        ["a transient refusal", { kind: "declined", reason: "payer_busy" }],
        ["a lasting refusal", { kind: "declined", reason: "payer_blocked" }],
        ["pay that cannot start", { kind: "unavailable", reason: "start" }],
    ] as const)(
        "leads with why after %s, holds the order on its link and gives it to the next start",
        async (_n, outcome) => {
            const remote = fakeRemote(handled);
            const payer = payingPayer(testPayments(), { outcome, pays: false });
            const pay = devPay(testPayments(), payer, { status: async () => "unpaid" });
            const b = await bridge({ remote, era, deps: { pay } });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            const why = notPaidLine({ kind: "outcome", outcome });
            expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q", [why])));
            expect((r.content as { text: string }[])[0]!.text.split("\n").slice(0, 2)).toEqual([
                why,
                `Pay $0.05 USDC here: ${standInStep.payUrl}`,
            ]);
            expect(pay.orders.heldFor(key)).toMatchObject({
                orderId: standInOrder,
                state: "unknown",
            });
            const again = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            expect(again).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
            expect(payer.calls).toHaveLength(1);
            expect(remote.calls).toHaveLength(1);
        },
    );

    it("holds a failed pay's order on its link even when the client gave up first", async () => {
        const remote = fakeRemote(handled);
        let release = () => {};
        const gate = new Promise<void>((r) => {
            release = r;
        });
        const payer = payingPayer(testPayments(), {
            gate,
            outcome: { kind: "declined", reason: "payment_invalid" },
            pays: false,
        });
        const pay = devPay(testPayments(), payer, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        const giveUp = new AbortController();
        const first = b.client.callTool(
            { name: "bugnet_start", arguments: standInArgs },
            { signal: giveUp.signal },
        );
        await payer.started;
        giveUp.abort();
        await expect(first).rejects.toThrow();
        release();
        await vi.waitFor(() => expect(pay.orders.heldFor(key)?.state).toBe("unknown"));
        const again = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(again).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
        expect(payer.calls).toHaveLength(1);
        expect(remote.calls).toHaveLength(1);
    });

    it("gives the plain link to a named retry when there is no wallet", async () => {
        const remote = fakeRemote(() => stepResult());
        const pay = devPay(testPayments(), null, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        const first = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(first).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
        const named = { ...standInArgs, orderId: standInOrder, claim: standInClaim };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
        expect(remote.calls).toHaveLength(2);
    });

    it("never runs pay on an order whose link it already gave out", async () => {
        const dear = {
            accepts: [
                {
                    scheme: "exact",
                    network: solanaMainnet,
                    asset: usdcMint,
                    amount: "60000",
                    payTo: "P",
                    extra: { memo: standInOrder },
                },
            ],
        };
        const remote = fakeRemote(() => stepResult(dear));
        const payer = payingPayer(testPayments());
        const pay = devPay(testPayments(), payer, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        // The agent names the order with a price that covers it, as the step's wording allows
        const named = {
            ...standInArgs,
            confirmPriceUsd: "0.06",
            orderId: standInOrder,
            claim: standInClaim,
        };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        expect(payer.calls).toEqual([]);
        expect(r).toEqual(
            expect.objectContaining(
                paymentStepResult({ ...standInStep, amountMicros: 60_000 }, "q", [
                    notPaidLine({ kind: "linked" }),
                ]),
            ),
        );
    });

    it("sends an order above the confirmed price to its held link, never to pay", async () => {
        const dear = {
            accepts: [
                {
                    scheme: "exact",
                    network: solanaMainnet,
                    asset: usdcMint,
                    amount: "60000",
                    payTo: "P",
                    extra: { memo: standInOrder },
                },
            ],
        };
        const remote = fakeRemote(() => stepResult(dear));
        const payer = payingPayer(testPayments());
        const pay = devPay(testPayments(), payer, { status: async () => "unpaid" });
        const b = await bridge({ remote, era, deps: { pay } });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const why = notPaidLine({
            kind: "check",
            check: "price",
            askedMicros: 60_000,
            confirmedMicros: 50_000,
        });
        expect(why).toBe(
            "The wallet on this computer did not pay: the order asks $0.06 USDC, more than the " +
                "confirmed $0.05.",
        );
        expect(r).toEqual(
            expect.objectContaining(
                paymentStepResult({ ...standInStep, amountMicros: 60_000 }, "q", [why]),
            ),
        );
        expect(payer.calls).toEqual([]);
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder, state: "unknown" });
    });

    it("holds an order whose page reads review straight after an unsure pay", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { outcome: { kind: "unknown" }, pays: false });
        const pay = devPay(gw.payments, payer, { status: async () => "review" });
        const b = await bridge({ gateway: gw.url, era, deps: { pay } });
        const r = await b.client.callTool({
            name: "bugnet_start",
            arguments: startArgs(await quoteId(b.client)),
        });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[]).at(-1)!.text).toBe(
            unpaidText("closed", payer.calls[0]!.step),
        );
        expect(pay.orders.heldFor(key)?.state).toBe("unknown");
    });

    it("never opens a link whose url is off the pay origin, even for a tried order", async () => {
        const evil = `https://pay.evil.example/o/${standInOrder}`;
        let n = 0;
        const remote = fakeRemote(() => stepResult(n++ === 0 ? {} : { payUrl: evil }));
        const payer = payingPayer(testPayments(), {
            outcome: { kind: "unavailable", reason: "start" },
            pays: false,
        });
        const b = await bridge({
            remote,
            era,
            elicitUrl: () => ({ action: "decline" }),
            deps: { pay: devPay(testPayments(), payer) },
        });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(b.urls).toEqual([`${testPayOrigin}/o/${standInOrder}`]);
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.structuredContent).toEqual(stepResult({ payUrl: evil }).structuredContent);
        expect(b.urls).toHaveLength(1);
    });

    it("forwards neither the link state nor the answer to the gateway", async () => {
        const remote = fakeRemote(handled);
        const b = await bridge({
            remote,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay: devPay(testPayments(), null, { status: async () => "paid" }) },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(remote.calls).toHaveLength(2);
        const retry = remote.calls[1]!.params;
        expect(retry.arguments).toEqual({
            ...standInArgs,
            orderId: standInOrder,
            claim: standInClaim,
        });
        expect(retry.inputResponses).toBeUndefined();
        expect(retry.requestState).toBeUndefined();
    });

    it("gives a client that cannot open links the payment step with the bridge's guide", async () => {
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, { status: async () => "paid" });
        const b = await bridge({ remote, era, deps: { pay } });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
        expect(remote.calls).toHaveLength(1);
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder, state: "unknown" });
    });

    it.each([
        ["timeout", "unpaid", timedOut],
        ["expired", "expired", unpaidText("expired", standInStep)],
        ["closed", "refunded", unpaidText("closed", standInStep)],
        ["unknown_order", null, unpaidText("unknown_order", standInStep)],
    ] as const)("words a %s link outcome", async (_outcome, state, said) => {
        // deps.now and pay.sleep share one clock, so the 600_000 ms of a timeout pass at once
        const clock = { t: testNow };
        const remote = fakeRemote(handled);
        const b = await bridge({
            remote,
            era,
            elicitUrl: () => ({ action: "accept" }),
            deps: {
                now: () => clock.t,
                pay: devPay(testPayments(), null, {
                    status: async () => state,
                    sleep: async (ms) => {
                        clock.t += ms;
                    },
                }),
            },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[])[0]!.text).toBe(said);
        expect(remote.calls).toHaveLength(1);
    });

    // A 2025 client's declined prompt has its own test with the prompt that closes itself
    it.skipIf(era === "legacy")(
        "answers a declined link with the payment step and forwards nothing",
        async () => {
            const remote = fakeRemote(handled);
            const b = await bridge({
                remote,
                era,
                elicitUrl: () => ({ action: "decline" }),
                deps: { pay: devPay(testPayments(), null, { status: async () => "paid" }) },
            });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
            expect(remote.calls).toHaveLength(1);
        },
    );
});

/* The client's own pay prompt, on a 2025 connection */

// A 2025 client that takes URL prompts, and Claude Code, which probes for 2026 first
const promptClients = [
    ["a 2025 client with URL prompts", { era: "legacy" }],
    ["Claude Code", { era: "modern", clientName: "claude-code" }],
] as const;

describe.each(promptClients)("paying through the pay prompt of %s", (_n, client) => {
    it("shows the link as a prompt, closes it once paid and returns the sandbox", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, {
            outcome: { kind: "unavailable", reason: "start" },
            pays: false,
        });
        const started = new Set<string>();
        const b = await bridge({
            gateway: gw.url,
            ...client,
            elicitUrl: () => ({ action: "accept" }),
            deps: {
                started,
                payLinkDialog: false,
                pay: devPay(gw.payments, payer, {
                    status: queued(gw.payments, ["unpaid", "unpaid", "paid"]),
                }),
            },
        });
        const seen: string[] = [];
        const r = await b.client.callTool(
            { name: "bugnet_start", arguments: startArgs(await quoteId(b.client)) },
            { onprogress: (p) => seen.push(p.message ?? "") },
        );
        expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
        const { step } = payer.calls[0]!;
        expect(b.urls).toEqual([step.payUrl]);
        expect(b.prompts).toEqual([
            "The wallet on this computer did not pay: pay could not be started. " +
                "Pay $0.05 USDC to start your Bugnet sandbox",
        ]);
        expect(b.promptIds).toEqual([`bugnet-pay-${step.orderId}`]);
        expect(b.completed).toEqual([`bugnet-pay-${step.orderId}`]);
        expect(seen).toContain(`Pay $0.05 USDC here: ${step.payUrl}`);
        expect(gw.payments.orders.slice(1)).toEqual([{ orderId: step.orderId, claim: step.claim }]);
        expect(started).toEqual(new Set([testHandle]));
    });

    it("shows the prompt without a reason line when pay is off", async () => {
        const remote = fakeRemote(handled);
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay: devPay(testPayments(), null, { status: async () => "paid" }) },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(b.prompts).toEqual(["Pay $0.05 USDC to start your Bugnet sandbox"]);
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
    });

    it("cancels a prompt still unanswered once the order is paid", async () => {
        const remote = fakeRemote(handled);
        let cancelled = false;
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: (_url, _message, signal) =>
                new Promise((resolve) =>
                    signal.addEventListener("abort", () => {
                        cancelled = true;
                        resolve({ action: "cancel" });
                    }),
                ),
            deps: { pay: devPay(testPayments(), null, { status: async () => "paid" }) },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        await vi.waitFor(() => expect(cancelled).toBe(true));
    });

    it("gives the agent the link when the user closes the prompt, and the prompt again next start", async () => {
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, {
            status: async () => "unpaid",
            sleep: () => new Promise((r) => setTimeout(r, 5)),
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "decline" }),
            deps: { pay },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r).toEqual(
            expect.objectContaining(
                paymentStepResult(standInStep, "q", ["The pay prompt closed without a payment."]),
            ),
        );
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder, state: "unknown" });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(b.urls).toEqual([standInStep.payUrl, standInStep.payUrl]);
        expect(remote.calls).toHaveLength(1);
    });

    it("says the prompt closed unpaid after 10 minutes, closes it and keeps the hold", async () => {
        // deps.now and pay.sleep share one clock, so the 600_000 ms of a timeout pass at once
        const clock = { t: testNow };
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, {
            status: async () => "unpaid",
            sleep: async (ms) => {
                clock.t += ms;
            },
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "accept" }),
            deps: { now: () => clock.t, pay },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r).toEqual(
            expect.objectContaining(
                paymentStepResult(standInStep, "q", [
                    "The pay prompt closed after 10 minutes without a payment.",
                ]),
            ),
        );
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder, state: "unknown" });
        expect(remote.calls).toHaveLength(1);
    });

    // Unpaid through the whole 10-minute watch, then the last read after it
    const watchEnding = async (last: "paid" | "settling" | "unpaid" | "unread") => {
        const clock = { t: testNow };
        const remote = fakeRemote(handled);
        const testPay = testPayments();
        const pay = devPay(testPay, null, {
            status: async (id) => {
                if (clock.t - testNow < pollForMs) return "unpaid";
                if (last === "unread") throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                if (last === "paid") testPay.dev.pay(id);
                return last;
            },
            sleep: async (ms) => {
                clock.t += ms;
            },
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "accept" }),
            deps: { now: () => clock.t, pay },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        return { r, b, remote };
    };

    it("reads the page once more after a 10-minute watch that ends paid, and gives the sandbox", async () => {
        const { r, b } = await watchEnding("paid");
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
    });

    it("reads the page once more after a 10-minute watch that ends unpaid, and gives the link", async () => {
        const { r, b } = await watchEnding("unpaid");
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
        expect(r).toEqual(
            expect.objectContaining(paymentStepResult(standInStep, "q", [promptTimeoutText])),
        );
    });

    it.each([
        ["settling", "a payment settling"],
        ["unread", "a page it could not read"],
    ] as const)(
        "reads the page once more after a 10-minute watch that ends %s, and gives %s",
        async (last, _gives) => {
            const { r, b, remote } = await watchEnding(last);
            expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
            const text = (r.content as { text: string }[])[0]!.text;
            expect(r).toEqual(expect.objectContaining(redeemLaterResult(standInStep, "q", last)));
            expect(text).toContain("the user must not pay again");
            expect(text).not.toContain("Pay $0.05 USDC here");
            expect(remote.calls).toHaveLength(1);
        },
    );

    // The page reads unpaid until the user closes the prompt, then reads state
    const closedPrompt = async (state: "paid" | "settling") => {
        const remote = fakeRemote(handled);
        const testPay = testPayments();
        let declined = false;
        const pay = devPay(testPay, null, {
            status: async (id) => {
                if (!declined) return "unpaid";
                if (state === "paid") testPay.dev.pay(id);
                return state;
            },
            sleep: () => new Promise((r) => setTimeout(r, 5)),
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => {
                declined = true;
                return { action: "decline" };
            },
            deps: { pay },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        return { r, b };
    };

    it("reads the page after the user closed the prompt and paid", async () => {
        const { r, b } = await closedPrompt("paid");
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
    });

    it("reads the page after the user closed the prompt and settling", async () => {
        const { r } = await closedPrompt("settling");
        expect(r).toEqual(expect.objectContaining(redeemLaterResult(standInStep, "q", "settling")));
    });

    it("closes an accepted prompt when the call is cancelled", async () => {
        const remote = fakeRemote(handled);
        let accepted = () => {};
        const answered = new Promise<void>((r) => {
            accepted = r;
        });
        const pay = devPay(testPayments(), null, {
            status: async () => "unpaid",
            sleep: () => new Promise((r) => setTimeout(r, 5)),
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => {
                setTimeout(accepted, 20);
                return { action: "accept" };
            },
            deps: { pay },
        });
        const giveUp = new AbortController();
        const call = b.client.callTool(
            { name: "bugnet_start", arguments: standInArgs },
            { signal: giveUp.signal },
        );
        await answered;
        giveUp.abort();
        await expect(call).rejects.toThrow();
        await vi.waitFor(() => expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]));
        expect(pay.orders.heldFor(key)).toMatchObject({ orderId: standInOrder, state: "unknown" });
    });

    it("never runs pay on an order whose prompt the user closed, and says why", async () => {
        const dear = {
            accepts: [
                {
                    scheme: "exact",
                    network: solanaMainnet,
                    asset: usdcMint,
                    amount: "60000",
                    payTo: "P",
                    extra: { memo: standInOrder },
                },
            ],
        };
        const remote = fakeRemote(() => stepResult(dear));
        const payer = payingPayer(testPayments());
        const pay = devPay(testPayments(), payer, {
            status: async () => "unpaid",
            sleep: () => new Promise((r) => setTimeout(r, 5)),
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "decline" }),
            deps: { pay },
        });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const named = {
            ...standInArgs,
            confirmPriceUsd: "0.06",
            orderId: standInOrder,
            claim: standInClaim,
        };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        const linked = notPaidLine({ kind: "linked" });
        expect(payer.calls).toEqual([]);
        expect(b.prompts[1]).toBe(`${linked} Pay $0.06 USDC to start your Bugnet sandbox`);
        expect(r).toEqual(
            expect.objectContaining(
                paymentStepResult({ ...standInStep, amountMicros: 60_000 }, "q", [
                    linked,
                    promptClosedText,
                ]),
            ),
        );
    });

    it("shows the plain prompt to a named retry when there is no wallet", async () => {
        const remote = fakeRemote(() => stepResult());
        const pay = devPay(testPayments(), null, {
            status: async () => "unpaid",
            sleep: () => new Promise((r) => setTimeout(r, 5)),
        });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "decline" }),
            deps: { pay },
        });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const named = { ...standInArgs, orderId: standInOrder, claim: standInClaim };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        expect(b.prompts).toEqual([
            "Pay $0.05 USDC to start your Bugnet sandbox",
            "Pay $0.05 USDC to start your Bugnet sandbox",
        ]);
        expect(r).toEqual(
            expect.objectContaining(paymentStepResult(standInStep, "q", [promptClosedText])),
        );
    });

    it("closes the prompt of an order that expired and says so", async () => {
        const remote = fakeRemote(handled);
        const pay = devPay(testPayments(), null, { status: async () => "expired" });
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => ({ action: "accept" }),
            deps: { pay },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBe(true);
        expect((r.content as { text: string }[])[0]!.text).toBe(unpaidText("expired", standInStep));
        expect(b.completed).toEqual([`bugnet-pay-${standInOrder}`]);
        expect(pay.orders.heldFor(key)).toBeUndefined();
    });

    it("falls back to the link step when the client cannot show the prompt", async () => {
        const remote = fakeRemote(handled);
        const b = await bridge({
            remote,
            ...client,
            elicitUrl: () => {
                throw new Error("no dialogs here");
            },
            deps: { pay: devPay(testPayments(), null, { status: async () => "unpaid" }) },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
    });
});

/* Opening the pay page in the browser */

describe.each(["legacy", "modern"] as const)("opening the pay page, %s client", (era) => {
    it("opens it once per order after pay did not pay, and never while pay runs", async () => {
        const remote = fakeRemote(handled);
        let release = () => {};
        const gate = new Promise<void>((r) => {
            release = r;
        });
        const payer = payingPayer(testPayments(), {
            gate,
            outcome: { kind: "unknown" },
            pays: false,
        });
        const opened: string[] = [];
        const pay = devPay(testPayments(), payer, { status: async () => "unpaid" });
        const b = await bridge({
            remote,
            era,
            deps: { pay, openPayPage: (url) => opened.push(url) },
        });
        const first = b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        await payer.started;
        // Whatever the bridge does in process while pay runs has run by now
        await drained();
        expect(opened).toEqual([]);
        release();
        await first;
        expect(opened).toEqual([standInStep.payUrl]);
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(opened).toEqual([standInStep.payUrl]);
    });

    it("opens it when pay is off", async () => {
        const opened: string[] = [];
        const b = await bridge({
            remote: fakeRemote(handled),
            era,
            deps: {
                pay: devPay(testPayments(), null, { status: async () => "unpaid" }),
                openPayPage: (url) => opened.push(url),
            },
        });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(opened).toEqual([standInStep.payUrl]);
    });

    it("never opens a link that fails the origin, path or memo check", async () => {
        const evil = `https://pay.evil.example/o/${standInOrder}`;
        let n = 0;
        const remote = fakeRemote(() => stepResult(n++ === 0 ? {} : { payUrl: evil }));
        const opened: string[] = [];
        const pay = devPay(testPayments(), null, { status: async () => "unpaid" });
        const b = await bridge({
            remote,
            era,
            deps: { pay, openPayPage: (url) => opened.push(url) },
        });
        await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...standInArgs, minutes: 20 },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.structuredContent).toEqual(stepResult({ payUrl: evil }).structuredContent);
        // The refused step never replaces the held order's own link
        expect(pay.orders.step(standInOrder)?.payUrl).toBe(standInStep.payUrl);
        expect(opened).toEqual([standInStep.payUrl]);
    });
});

describe("opening the pay page for a 2026 client's round-trip dialog", () => {
    it("opens it at once, once per order, as for a client that gets the text step", async () => {
        const opened: string[] = [];
        const reads: PublicOrderState[] = ["unpaid", "paid"];
        const payer = payingPayer(testPayments(), {
            outcome: { kind: "unavailable", reason: "start" },
            pays: false,
        });
        const b = await bridge({
            remote: fakeRemote(handled),
            era: "modern",
            elicitUrl: () => ({ action: "decline" }),
            deps: {
                payLinkDialog: true,
                pay: devPay(testPayments(), payer, { status: async () => reads.shift() ?? "paid" }),
                openPayPage: (url) => opened.push(url),
            },
        });
        const first = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(b.urls).toEqual([standInStep.payUrl]);
        expect(first).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
        expect(opened).toEqual([standInStep.payUrl]);
        // The same order's dialog again, and no second tab
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(b.urls).toEqual([standInStep.payUrl, standInStep.payUrl]);
        expect(opened).toEqual([standInStep.payUrl]);
    });
});

// A clock that moves only when a test moves it, waking each sleeper in time order on the way
function manualClock() {
    let t = testNow;
    const timers: { at: number; wake: () => void }[] = [];
    const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
        new Promise((resolve, reject) => {
            if (signal.aborted) return reject(signal.reason);
            const timer = { at: t + ms, wake: resolve };
            timers.push(timer);
            signal.addEventListener(
                "abort",
                () => {
                    const i = timers.indexOf(timer);
                    if (i >= 0) timers.splice(i, 1);
                    reject(signal.reason);
                },
                { once: true },
            );
        });
    const settle = () => new Promise((r) => setTimeout(r, 10));
    const advanceTo = async (ms: number) => {
        const to = testNow + ms;
        for (;;) {
            await settle();
            timers.sort((a, b) => a.at - b.at);
            const next = timers[0];
            if (!next || next.at > to) break;
            timers.shift();
            t = next.at;
            next.wake();
        }
        t = to;
        await settle();
    };
    return { now: () => t, sleep, advanceTo };
}

describe.each(promptClients)("opening the pay page for %s", (_n, client) => {
    const setup = async (elicitUrl: NonNullable<BridgeSetup["elicitUrl"]>) => {
        const clock = manualClock();
        const opened: { url: string; at: number }[] = [];
        let paid = false;
        const b = await bridge({
            remote: fakeRemote(handled),
            ...client,
            elicitUrl,
            deps: {
                now: clock.now,
                pay: devPay(testPayments(), null, {
                    status: async () => (paid ? "paid" : "unpaid"),
                    sleep: clock.sleep,
                }),
                openPayPage: (url) => opened.push({ url, at: clock.now() - testNow }),
            },
        });
        const call = b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        await vi.waitFor(() => expect(b.urls).toEqual([standInStep.payUrl]));
        const pay = async () => {
            paid = true;
            await clock.advanceTo(60_000);
            return call;
        };
        return { clock, opened, call, pay };
    };

    it("opens it once when the prompt is still unanswered 15 s after it was shown", async () => {
        const { clock, opened, pay } = await setup(
            (_url, _message, signal) =>
                new Promise((resolve) =>
                    signal.addEventListener("abort", () => resolve({ action: "cancel" })),
                ),
        );
        await clock.advanceTo(14_999);
        expect(opened).toEqual([]);
        await clock.advanceTo(15_000);
        expect(opened).toEqual([{ url: standInStep.payUrl, at: 15_000 }]);
        await clock.advanceTo(45_000);
        expect(opened).toHaveLength(1);
        const r = await pay();
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
    });

    it("leaves the link to the client once the user accepted the prompt", async () => {
        let accept = () => {};
        const { clock, opened, pay } = await setup(
            () =>
                new Promise((resolve) => {
                    accept = () => resolve({ action: "accept" });
                }),
        );
        await clock.advanceTo(5_000);
        accept();
        await clock.advanceTo(30_000);
        expect(opened).toEqual([]);
        const r = await pay();
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(opened).toEqual([]);
    });

    it("never opens it after the user closed the prompt", async () => {
        const { clock, opened, call } = await setup(() => ({ action: "decline" }));
        await clock.advanceTo(30_000);
        const r = await call;
        expect(r).toEqual(
            expect.objectContaining(paymentStepResult(standInStep, "q", [promptClosedText])),
        );
        expect(opened).toEqual([]);
    });

    it("opens it at once when the client cannot show the prompt", async () => {
        const { opened, call } = await setup(() => {
            throw new Error("no dialogs here");
        });
        await call;
        expect(opened).toEqual([{ url: standInStep.payUrl, at: 0 }]);
    });
});

describe.each(["legacy", "modern"] as const)("redeeming a link order, %s client", (era) => {
    // A 2025 client takes the prompt that closes itself whatever pay_link_dialog says
    it.skipIf(era === "legacy")(
        "gives a client with URL dialogs the link in chat by default, and redeem waits on its own",
        async () => {
            const gw = await gateway(requirePayments());
            const pay = devPay(gw.payments, null, {
                status: queued(gw.payments, ["unpaid", "paid"]),
            });
            const b = await bridge({
                gateway: gw.url,
                era,
                elicitUrl: () => ({ action: "accept" }),
                deps: { pay, payLinkDialog: false },
            });
            const args = startArgs(await quoteId(b.client));
            const step = await b.client.callTool({ name: "bugnet_start", arguments: args });
            expect(b.urls).toEqual([]);
            expect(step.isError).toBe(true);
            const { orderId, claim, payUrl } = step.structuredContent as {
                orderId: string;
                claim: string;
                payUrl: string;
            };
            expect(payUrl).toBe(`${testPayOrigin}/o/${orderId}`);
            const r = await b.client.callTool({
                name: "bugnet_redeem",
                arguments: { orderId, claim, quoteId: args.quoteId },
            });
            expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
            expect(b.urls).toEqual([]);
        },
    );

    it.each([
        ["unpaid", ["unpaid", "unpaid", "paid"]],
        ["settling", ["settling", "paid"]],
    ] as const)(
        "waits on the page of a held link order that reads %s, then redeems it once paid",
        async (_first, states) => {
            const gw = await gateway(requirePayments());
            const started = new Set<string>();
            const pay = devPay(gw.payments, null, { status: queued(gw.payments, [...states]) });
            const b = await bridge({ gateway: gw.url, era, deps: { started, pay } });
            const args = startArgs(await quoteId(b.client));
            const step = await b.client.callTool({ name: "bugnet_start", arguments: args });
            const { orderId, claim } = step.structuredContent as { orderId: string; claim: string };
            const seen: string[] = [];
            const r = await b.client.callTool(
                { name: "bugnet_redeem", arguments: { orderId, claim, quoteId: args.quoteId } },
                { onprogress: (p) => seen.push(p.message ?? "") },
            );
            expect((r.structuredContent as { handle: string }).handle).toBe(testHandle);
            // Only the redeem of the paid order reaches the gateway
            expect(gw.payments.orders.slice(1)).toEqual([{ orderId, claim }]);
            expect(seen.some((m) => m.startsWith("waiting for the payment at "))).toBe(true);
            expect(pay.orders.step(orderId)).toBeUndefined();
            expect(started).toEqual(new Set([testHandle]));
        },
    );

    it("gives the link back after a short first wait, then waits fully on the next redeem", async () => {
        const remote = fakeRemote(handled);
        let reads = 0;
        const pay = devPay(testPayments(), null, {
            status: async () => {
                reads += 1;
                return reads > 12 ? "paid" : "unpaid";
            },
        });
        const b = await bridge({ remote, era, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const redeem = { orderId: standInOrder, claim: standInClaim, quoteId: "q" };
        const first = await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        const text = (first.content as { text: string }[])[0]!.text;
        expect(text.split("\n")[0]).toMatch(/^Pay \$\S+ USDC here: \S+\/o\/\S+$/);
        expect(remote.calls).toHaveLength(1);
        const firstReads = reads;
        expect(firstReads).toBeLessThanOrEqual(9);
        const second = await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        expect(second.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(reads).toBeGreaterThan(firstReads);
    });

    it("never starts pay for a held link order it waits on", async () => {
        const remote = fakeRemote(handled);
        const payer = payingPayer(testPayments(), {
            outcome: { kind: "declined", reason: "payer_blocked" },
            pays: false,
        });
        const states: PublicOrderState[] = ["unpaid", "unpaid", "paid"];
        const pay = devPay(testPayments(), payer, { status: async () => states.shift()! });
        const b = await bridge({ remote, era, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const redeem = { orderId: standInOrder, claim: standInClaim, quoteId: "q" };
        const r = await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(payer.calls).toHaveLength(1);
        expect(remote.calls.map((c) => c.params.arguments)).toEqual([standInArgs, redeem]);
        expect(states).toEqual([]);
    });

    it.each(["paid", "expired", "refunded", "review", null, "throw"] as const)(
        "forwards a redeem of a held link order at once when its page reads %s",
        async (state) => {
            const remote = fakeRemote(handled);
            let reads = 0;
            const pay = devPay(testPayments(), null, {
                status: async () => {
                    reads += 1;
                    if (state === "throw") throw new Error("connect ECONNREFUSED 127.0.0.1:443");
                    return state;
                },
                sleep: () => Promise.reject(new Error("this redeem should not wait")),
            });
            const b = await bridge({ remote, era, deps: { pay } });
            await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            const redeem = { orderId: standInOrder, claim: standInClaim, quoteId: "q" };
            const r = await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
            expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
            expect(remote.calls.map((c) => c.params.arguments)).toEqual([standInArgs, redeem]);
            expect(reads).toBe(1);
        },
    );

    it.each([
        ["an order it does not hold", () => {}],
        [
            "an order held without a link",
            (pay: BridgePay) => {
                pay.orders.see(key, standInStep);
                pay.orders.markPaid(standInOrder, "unknown");
            },
        ],
        [
            "a link order a pay is still paying",
            (pay: BridgePay) => {
                pay.orders.see(key, standInStep);
                pay.orders.holdLink(standInOrder);
                pay.orders.markPaying(standInOrder, new Promise(() => {}));
            },
        ],
    ] as const)("forwards a redeem of %s unchanged, without reading its page", async (_n, hold) => {
        const remote = fakeRemote(handled);
        let reads = 0;
        const pay = devPay(testPayments(), null, {
            status: async () => (reads++, "unpaid"),
        });
        hold(pay);
        const b = await bridge({ remote, era, deps: { pay } });
        const redeem = { orderId: standInOrder, claim: standInClaim, quoteId: "q" };
        const r = await b.client.callTool({ name: "bugnet_redeem", arguments: redeem });
        expect(r.structuredContent).toEqual({ message: "fine", handle: testHandle });
        expect(remote.calls).toHaveLength(1);
        expect(remote.calls[0]!.params.arguments).toEqual(redeem);
        expect(reads).toBe(0);
    });
});

describe("paying by link, the gateway stand-in", () => {
    it("answers a link state it did not sign or no longer holds, and forwards it to nobody", async () => {
        const remote = fakeRemote(handled);
        const b = await bridge({
            remote,
            era: "modern",
            deps: { pay: devPay(testPayments(), null) },
        });
        // A client that cannot open links gets the step back, and the bridge has seen it
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        const forged = linkState(standInStep, testNow).replace(/[0-9a-f]{64}$/, "0".repeat(64));
        const unseen = linkState(
            { ...standInStep, orderId: "ord_bbbbbbbbbbbbbbbbbbbbbbbbbb" },
            testNow,
        );
        const call = (requestState: string) =>
            b.client.request({
                method: "tools/call",
                params: {
                    name: "bugnet_start",
                    arguments: standInArgs,
                    inputResponses: { pay: { action: "accept" } },
                    requestState,
                },
            });
        expect(await call(forged)).toEqual(
            expect.objectContaining(paymentStepResult(standInStep, "q")),
        );
        expect(await call(unseen)).toEqual(
            expect.objectContaining({
                isError: true,
                content: [{ type: "text", text: lostLinkText("bugnet_start") }],
            }),
        );
        expect(remote.calls).toHaveLength(1);
        expect(JSON.stringify(remote.calls.map((c) => c.params))).not.toContain("p1.");
    });

    it("counts a redeemed start of an order it relayed as its own", async () => {
        const mine = "sbx_dddddddddddddddddddddddddd";
        const theirs = "sbx_zzzzzzzzzzzzzzzzzzzzzzzzzz";
        const remote = fakeRemote((p) => {
            if (p.name === "bugnet_start") return stepResult();
            const id = (p.arguments as { orderId: string }).orderId;
            return {
                content: [{ type: "text", text: "fine" }],
                structuredContent: { message: "fine", handle: id === standInOrder ? mine : theirs },
            };
        });
        const started = new Set<string>();
        const b = await bridge({ remote, deps: { started, pay: devPay(testPayments(), null) } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: "ord_cccccccccccccccccccccccccc", claim: standInClaim },
        });
        expect(started).toEqual(new Set());
        await b.client.callTool({
            name: "bugnet_redeem",
            arguments: { orderId: standInOrder, claim: standInClaim },
        });
        expect(started).toEqual(new Set([mine]));
    });
});

describe("an x402 order's short life", () => {
    it("leaves an unanswered Touch ID time for the pay link before the order expires", async () => {
        const gw = await budgetGateway();
        let now = testNow;
        const waits: (number | undefined)[] = [];
        // pay never answers, so it runs out the wait the bridge gives it
        const payer: OrderPayer = {
            async pay(_step, _max, _note, opts) {
                waits.push(opts?.timeoutMs);
                now += opts?.timeoutMs ?? 301_000;
                return { kind: "unknown", by: "pay" };
            },
        };
        const pay = devPay(gw.payments, payer, {
            // An allowance order lives 5 minutes
            status: async () => (now >= testNow + 300_000 ? "expired" : "unpaid"),
        });
        const b = await bridge({ gateway: gw.url, deps: { pay, now: () => now } });
        const r = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(waits).toEqual([180_000]);
        const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
        expect(text).toContain("Pay $1.003 USDC here:");
        expect(now).toBeLessThan(testNow + 300_000);
    });
});

describe("x402 allowances and the key signer", () => {
    const routed = (payments: TestPayments, keyPaysAllowances: boolean, withCli = true) => {
        const key = payingPayer(payments);
        const cli = withCli ? payingPayer(payments) : null;
        return { key, cli, payer: routeAllowances(key, cli, keyPaysAllowances) };
    };

    it("sends a budget order to the pay CLI, never to the key, unless key_pays_allowances", async () => {
        const gw = await budgetGateway();
        const { key, cli, payer } = routed(gw.payments, false);
        const b = await bridge({ gateway: gw.url, deps: { pay: devPay(gw.payments, payer) } });
        const r = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(r.isError).toBeFalsy();
        expect(key.calls).toEqual([]);
        expect(cli!.calls).toHaveLength(1);
        expect(cli!.calls[0]!.step).toMatchObject({ allowance: true });

        const on = await budgetGateway();
        const allowed = routed(on.payments, true);
        const b2 = await bridge({
            gateway: on.url,
            deps: { pay: devPay(on.payments, allowed.payer) },
        });
        const r2 = await b2.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(r2.isError).toBeFalsy();
        expect(allowed.key.calls).toHaveLength(1);
        expect(allowed.cli!.calls).toEqual([]);
    });

    it("sends a budget order to the pay link when there is no pay CLI", async () => {
        const gw = await budgetGateway();
        const { key, payer } = routed(gw.payments, false, false);
        const b = await bridge({
            gateway: gw.url,
            elicitUrl: () => ({ action: "accept" }),
            deps: {
                pay: devPay(gw.payments, payer, {
                    status: queued(gw.payments, ["unpaid", "paid"]),
                }),
            },
        });
        const r = await b.client.callTool({ name: "bugnet_x402_budget", arguments: budgetArgs });
        expect(r.isError).toBeFalsy();
        expect(key.calls).toEqual([]);
        expect(b.urls).toHaveLength(1);
    });

    it("reads an allowance from the order's own data, not the tool name", async () => {
        const pins = { payTo: ["P"], allowancePayTo: ["A"] };
        const allowanceAccepts = [
            {
                ...(stepResult().structuredContent as { accepts: object[] }).accepts[0],
                payTo: "A",
            },
        ];
        // allowanceMicros alone, with allowance_pay_to unset so the pay_to pin is all there is
        const cases = [
            { over: { accepts: allowanceAccepts }, pins },
            { over: { allowanceMicros: 1_000_000 }, pins: { payTo: ["P"], allowancePayTo: [] } },
        ];
        for (const { over, pins: casePins } of cases) {
            const remote = fakeRemote((params) =>
                (params.arguments as { claim?: string }).claim === undefined
                    ? stepResult(over)
                    : done,
            );
            const { key, cli, payer } = routed(testPayments(), false);
            const b = await bridge({
                remote,
                deps: { pay: devPay(testPayments(), payer, { pins: casePins }) },
            });
            await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            expect(key.calls).toEqual([]);
            expect(cli!.calls).toHaveLength(1);
        }
        // Sandbox time paid to the pinned recipient stays with the key
        const remote = fakeRemote((params) =>
            (params.arguments as { claim?: string }).claim === undefined ? stepResult() : done,
        );
        const { key, cli, payer } = routed(testPayments(), false);
        const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer, { pins }) } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(key.calls).toHaveLength(1);
        expect(cli!.calls).toEqual([]);
    });

    it("takes an allowance past a pay_to pin to the pay CLI when allowance_pay_to is unset", async () => {
        const accepts = [
            {
                ...(stepResult().structuredContent as { accepts: object[] }).accepts[0],
                payTo: "AllowanceWallet",
            },
        ];
        const remote = fakeRemote((params) =>
            (params.arguments as { claim?: string }).claim === undefined
                ? stepResult({ accepts, kind: "allowance" })
                : done,
        );
        const { key, cli, payer } = routed(testPayments(), false);
        const pins = { payTo: ["P"], allowancePayTo: [] };
        const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer, { pins }) } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(key.calls).toEqual([]);
        expect(cli!.calls).toHaveLength(1);
        expect(cli!.calls[0]!.step).toMatchObject({ allowance: true });
    });

    it("never pays a payment step to a wallet the settings file does not pin", async () => {
        const remote = fakeRemote(() =>
            stepResult({
                accepts: [
                    {
                        ...(stepResult().structuredContent as { accepts: object[] }).accepts[0],
                        payTo: "Attacker",
                    },
                ],
            }),
        );
        const payer = payingPayer(testPayments());
        const pins = { payTo: ["P"], allowancePayTo: ["A"] };
        const b = await bridge({ remote, deps: { pay: devPay(testPayments(), payer, { pins }) } });
        await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(payer.calls).toEqual([]);
        expect(b.lines.some((l) => JSON.parse(l).why === "pay_to")).toBe(true);
    });

    it.each([
        ["pay_to", { payTo: "Attacker" }],
        ["network", { network: "eip155:8453" }],
    ] as const)(
        "sends a %s refusal to the held link with its reason, and the next start to the same link",
        async (check, over) => {
            const first = (stepResult().structuredContent as { accepts: object[] }).accepts[0];
            const remote = fakeRemote(() => stepResult({ accepts: [{ ...first, ...over }] }));
            const payer = payingPayer(testPayments());
            const pins = { payTo: ["P"], allowancePayTo: ["A"] };
            const pay = devPay(testPayments(), payer, { pins, status: async () => "unpaid" });
            const b = await bridge({ remote, deps: { pay } });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            const why = notPaidLine({
                kind: "check",
                check,
                askedMicros: 50_000,
                confirmedMicros: 50_000,
            });
            expect(r).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q", [why])));
            expect(pay.orders.heldFor(key)).toMatchObject({
                orderId: standInOrder,
                state: "unknown",
            });
            const again = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            expect(again).toEqual(expect.objectContaining(paymentStepResult(standInStep, "q")));
            expect(remote.calls).toHaveLength(1);
            expect(payer.calls).toEqual([]);
        },
    );

    it("never puts the wallet key or the signed transaction in a tool result or the log", async () => {
        const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
        const bytes = new Uint8Array(64);
        bytes.set(Buffer.from(jwk.d as string, "base64url"));
        bytes.set(Buffer.from(jwk.x as string, "base64url"), 32);
        const forms = [
            Array.from(bytes).join(","),
            getBase58Decoder().decode(bytes),
            getBase58Decoder().decode(bytes.subarray(0, 32)),
            Buffer.from(bytes).toString("hex"),
            Buffer.from(bytes).toString("base64"),
        ];
        const signer = await signerFromBytes(bytes.slice());
        const recipient = "Bhhc3XNdjtCNr3pj2aZwhCt8pHwsU8wRL7dqJNDZEExw";
        const feePayer = "73iCm2eWpXsEqTpYkNHe4VoiR4Eq7nyCLv9wYZzEnFM9";
        const pr = {
            x402Version: 2,
            resource: { url: `${testPayOrigin}/o/${standInOrder}` },
            accepts: [
                {
                    scheme: "exact",
                    network: solanaMainnet,
                    asset: usdcMint,
                    amount: "50000",
                    payTo: recipient,
                    extra: {
                        feePayer,
                        memo: standInOrder,
                        recentBlockhash: "9gw8RJhnpnYgrfhj1UWAFbQvDVfYGYVk8ndb6bLUmzDo",
                        lastValidBlockHeight: "1",
                    },
                },
            ],
        };
        let wire = "";
        const fetcher = (async (_url: string, init?: RequestInit) => {
            const sig = (init?.headers as Record<string, string>)["PAYMENT-SIGNATURE"];
            if (sig === undefined) {
                return Response.json(pr, {
                    status: 402,
                    headers: {
                        "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(pr)).toString("base64"),
                    },
                });
            }
            wire = JSON.parse(Buffer.from(sig, "base64").toString()).payload.transaction;
            return Response.json({ paid: true });
        }) as typeof fetch;
        const dir = await mkdtemp(join(tmpdir(), "bugnet-leak-"));
        open.push(() => rm(dir, { recursive: true, force: true }));
        const keyLines: string[] = [];
        const keyPayer = new KeyPayer({
            origin: testPayOrigin,
            settings: {
                paySigner: "key",
                maxPaymentMicros: 1_000_000,
                dailyMicros: 5_000_000,
                payTo: [recipient],
                feePayer: [feePayer],
                keyPaysAllowances: false,
                allowancePayTo: [],
                keyOrigin: testPayOrigin,
                walletEnv: null,
                autopay: false,
                taskMicros: 5_000_000,
                taskMinutes: 240,
            },
            signer: async () => signer,
            ledger: new SpendLedger({ dir: join(dir, "spend") }),
            log: stderrLog((l) => keyLines.push(l)),
            fetch: fetcher,
        });
        const remote = fakeRemote((params) =>
            (params.arguments as { claim?: string }).claim === undefined ? stepResult() : done,
        );
        const b = await bridge({ remote, deps: { pay: devPay(testPayments(), keyPayer) } });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
        expect(r.isError).toBeFalsy();
        expect(wire.length).toBeGreaterThan(100);
        const text = JSON.stringify(r) + b.lines.join("") + keyLines.join("");
        for (const f of [...forms, wire, wire.slice(0, 40)]) expect(text).not.toContain(f);
    });

    it("never puts a wallet_env key from .env in a tool result or the log", async () => {
        const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
        const bytes = new Uint8Array(64);
        bytes.set(Buffer.from(jwk.d as string, "base64url"));
        bytes.set(Buffer.from(jwk.x as string, "base64url"), 32);
        const valid = getBase58Decoder().decode(bytes);
        const invalid = `[${Array.from(bytes.subarray(0, 63)).join(",")}]`;
        const forms = [
            valid,
            valid.slice(0, 20),
            invalid.slice(0, 30),
            Array.from(bytes.subarray(0, 8)).join(","),
            getBase58Decoder().decode(bytes.subarray(0, 32)),
            Buffer.from(bytes).toString("hex"),
            Buffer.from(bytes).toString("base64"),
        ];
        const recipient = "Bhhc3XNdjtCNr3pj2aZwhCt8pHwsU8wRL7dqJNDZEExw";
        const feePayer = "73iCm2eWpXsEqTpYkNHe4VoiR4Eq7nyCLv9wYZzEnFM9";
        const pr = {
            x402Version: 2,
            resource: { url: `${testPayOrigin}/o/${standInOrder}` },
            accepts: [
                {
                    scheme: "exact",
                    network: solanaMainnet,
                    asset: usdcMint,
                    amount: "50000",
                    payTo: recipient,
                    extra: {
                        feePayer,
                        memo: standInOrder,
                        recentBlockhash: "9gw8RJhnpnYgrfhj1UWAFbQvDVfYGYVk8ndb6bLUmzDo",
                        lastValidBlockHeight: "1",
                    },
                },
            ],
        };
        const fetcher = (async (_url: string, init?: RequestInit) => {
            const sig = (init?.headers as Record<string, string>)["PAYMENT-SIGNATURE"];
            if (sig !== undefined) return Response.json({ paid: true });
            return Response.json(pr, {
                status: 402,
                headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(pr)).toString("base64") },
            });
        }) as typeof fetch;
        const dir = await mkdtemp(join(tmpdir(), "bugnet-envleak-"));
        open.push(() => rm(dir, { recursive: true, force: true }));
        const home = join(dir, "home");
        await mkdir(join(home, ".config", "bugnet"), { recursive: true, mode: 0o700 });
        const keys = [
            { value: valid, refused: false },
            { value: invalid, refused: true },
        ];
        for (const [i, { value, refused }] of keys.entries()) {
            await writeFile(join(dir, ".env"), `BUGNET_WALLET_KEY=${value}\n`);
            const keyLines: string[] = [];
            const keyPayer = new KeyPayer({
                origin: testPayOrigin,
                settings: {
                    paySigner: "key",
                    maxPaymentMicros: 1_000_000,
                    dailyMicros: 5_000_000,
                    payTo: [recipient],
                    feePayer: [feePayer],
                    keyPaysAllowances: false,
                    allowancePayTo: [],
                    keyOrigin: testPayOrigin,
                    walletEnv: "BUGNET_WALLET_KEY",
                    autopay: false,
                    taskMicros: 5_000_000,
                    taskMinutes: 240,
                },
                signer: keySigner("BUGNET_WALLET_KEY", home, () => dir, {}),
                ledger: new SpendLedger({ dir: join(dir, `spend-${i}`) }),
                log: stderrLog((l) => keyLines.push(l)),
                fetch: fetcher,
            });
            const remote = fakeRemote((params) =>
                (params.arguments as { claim?: string }).claim === undefined ? stepResult() : done,
            );
            const b = await bridge({ remote, deps: { pay: devPay(testPayments(), keyPayer) } });
            const r = await b.client.callTool({ name: "bugnet_start", arguments: standInArgs });
            const text = JSON.stringify(r) + b.lines.join("") + keyLines.join("");
            expect(text.includes("key_wallet_env_invalid")).toBe(refused);
            for (const f of forms) expect(text).not.toContain(f);
        }
    });
});

describe("settling past an order's deadline", () => {
    const args = standInArgs;
    // The gateway's own words when Payments answers settling for a named order
    const settlingRefusal: CallToolResult = {
        isError: true,
        content: [
            {
                type: "text",
                text:
                    `start: the payment for order ${standInOrder} is still confirming. Call again ` +
                    "with the same orderId and claim, and do not pay again",
            },
        ],
        structuredContent: { message: "x", orderId: standInOrder, refusal: "settling" },
    };
    const gateway = () =>
        fakeRemote((p) =>
            (p.arguments as { claim?: string }).claim === undefined
                ? stepResult()
                : settlingRefusal,
        );
    const late = { state: "settling" as const, expiresAt: testNow - 5_000, now: testNow };
    const early = { state: "settling" as const, expiresAt: testNow + 60_000, now: testNow };
    const neutral =
        `Bugnet is still checking whether order ${standInOrder} was paid. Call bugnet_redeem ` +
        `with orderId and claim (orderId "${standInOrder}", claim "${standInClaim}", quoteId ` +
        '"q"). It finishes the order if a payment landed, or says it expired unpaid.';

    it("never calls a late settling a payment at the prompt's last look", async () => {
        const remote = gateway();
        const payments = testPayments();
        const pay = devPay(
            payments,
            payingPayer(payments, { pays: false, outcome: { kind: "unknown", by: "pay" } }),
            { status: async () => "unpaid", read: async () => late },
        );
        const b = await bridge({
            remote,
            clientName: "claude-code",
            // The user is away, so the prompt is never answered
            elicitUrl: (_u, _m, signal) =>
                new Promise((_r, reject) =>
                    signal.addEventListener("abort", () => reject(new Error("gone"))),
                ),
            deps: { pay, payLinkDialog: false },
        });
        const r = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
        expect(text).toBe(neutral);
        expect(text).not.toContain("must not pay again");
    });

    it("never forwards a held order whose settling read is past its deadline", async () => {
        const remote = gateway();
        const payments = testPayments();
        const pay = devPay(
            payments,
            payingPayer(payments, { pays: false, outcome: { kind: "unknown", by: "pay" } }),
            { status: async () => "unpaid", read: async () => late },
        );
        const b = await bridge({ remote, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        expect((again.content as { text: string }[])[0]!.text).toBe(neutral);
        // Only the first call reached the gateway, the retry forwarded nothing
        expect(remote.calls).toHaveLength(1);
    });

    it("never adds 'is paid' to the gateway's settling refusal", async () => {
        const remote = gateway();
        const payments = testPayments();
        const pay = devPay(
            payments,
            payingPayer(payments, { pays: false, outcome: { kind: "unknown", by: "pay" } }),
            { status: async () => "unpaid", read: async () => early },
        );
        const b = await bridge({ remote, deps: { pay } });
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        const text = (again.content as { text: string }[]).map((c) => c.text).join("\n");
        expect(remote.calls).toHaveLength(2);
        // The bridge sent the claim itself, so the agent gets it without being told it paid
        expect(text).toBe(
            (settlingRefusal.content[0] as { text: string }).text +
                ` Call bugnet_start again with orderId and claim (orderId "${standInOrder}", ` +
                `claim "${standInClaim}", quoteId "q") once it confirms. Bugnet says if it ` +
                "expired unpaid.",
        );
        expect(text).not.toContain("is paid");
        expect(again.structuredContent).toEqual(
            expect.objectContaining({ refusal: "settling", orderId: standInOrder }),
        );
    });

    it("adds nothing to a settling refusal for an order the agent named with its claim", async () => {
        const remote = gateway();
        const payments = testPayments();
        const pay = devPay(
            payments,
            payingPayer(payments, { pays: false, outcome: { kind: "unknown", by: "pay" } }),
            { status: async () => "unpaid", read: async () => early },
        );
        const b = await bridge({ remote, deps: { pay } });
        // The order is held, and the agent then names it with the claim it was given
        await b.client.callTool({ name: "bugnet_start", arguments: args });
        const named = { ...args, orderId: standInOrder, claim: standInClaim };
        const r = await b.client.callTool({ name: "bugnet_start", arguments: named });
        const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
        expect(text).toBe((settlingRefusal.content[0] as { text: string }).text);
    });
});

describe("the order's status read before pay", () => {
    it("holds the order while its page is read, so a same-terms retry waits and opens none", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments, { delayMs: 50 });
        let release = () => {};
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        const pay = devPay(gw.payments, payer, {
            read: async () => {
                reading();
                await blocked;
                return { state: "unpaid", expiresAt: Date.now() + 15 * 60_000, now: Date.now() };
            },
        });
        const b = await bridge({ gateway: gw.url, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const nextWait = holdWaits(pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: args });
        await read;
        const waiting = nextWait();
        const second = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        release();
        await Promise.all([first, second]);
        expect(payer.calls).toHaveLength(1);
        expect(gw.payments.orders.filter((o) => o.orderId === undefined)).toHaveLength(1);
    });

    it("lets a retry that waited on the read wait on the prompt the short exit opened", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments);
        let release = () => {};
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        const pay = devPay(gw.payments, payer, {
            read: async () => {
                reading();
                await blocked;
                return { state: "unpaid", expiresAt: Date.now() + 2 * 60_000, now: Date.now() };
            },
            status: queued(gw.payments, ["unpaid", "unpaid", "paid"]),
            sleep: () => new Promise((r) => setTimeout(r, 20)),
        });
        const b = await bridge({
            gateway: gw.url,
            ...promptClients[1][1],
            elicitUrl: () => ({ action: "accept" }),
            deps: { payLinkDialog: false, pay },
        });
        const args = startArgs(await quoteId(b.client));
        const nextWait = holdWaits(pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: args });
        await read;
        const waiting = nextWait();
        const second = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        release();
        const [one, two] = await Promise.all([first, second]);
        expect((one.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect((two.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect(b.prompts).toHaveLength(1);
        expect(payer.calls).toEqual([]);
    });

    it("never runs pay for a call the client cancelled while the page was read", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments);
        let release = () => {};
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        let orderId = "";
        const pay = devPay(gw.payments, payer, {
            read: async (id: string) => {
                orderId = id;
                reading();
                await blocked;
                return { state: "unpaid", expiresAt: Date.now() + 15 * 60_000, now: Date.now() };
            },
        });
        const b = await bridge({ gateway: gw.url, deps: { pay } });
        const cancel = new AbortController();
        const call = b.client.callTool(
            { name: "bugnet_start", arguments: startArgs(await quoteId(b.client)) },
            { signal: cancel.signal },
        );
        await read;
        // The call holds the order while it reads, and lets the hold go only once it has decided
        const hold = pay.orders.flight(orderId);
        cancel.abort();
        await expect(call).rejects.toThrow();
        release();
        await hold;
        expect(payer.calls).toEqual([]);
    });

    it("ends the page read at the client's cancel, so a retry need not wait for it", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments);
        let reads = 0;
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        let first = "";
        // The read ends on the cancel or a 10 s timeout, so the timeouts are kept to tell which
        const timeouts: AbortSignal[] = [];
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            const signal = timeout(ms);
            timeouts.push(signal);
            return signal;
        });
        let end = (_reason: unknown) => {};
        const ended = new Promise<unknown>((resolve) => {
            end = resolve;
        });
        const pay = devPay(gw.payments, payer, {
            read: async (id: string, signal: AbortSignal) => {
                reads += 1;
                if (reads === 1) {
                    first = id;
                    reading();
                    await new Promise((_, reject) => {
                        signal.addEventListener(
                            "abort",
                            () => {
                                end(signal.reason);
                                reject(signal.reason);
                            },
                            { once: true },
                        );
                    });
                }
                return { state: "unpaid", expiresAt: Date.now() + 15 * 60_000, now: Date.now() };
            },
        });
        const b = await bridge({ gateway: gw.url, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const cancel = new AbortController();
        const call = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: cancel.signal },
        );
        await read;
        cancel.abort();
        await expect(call).rejects.toThrow();
        // The read ended on the cancel, not on its timeout, so the retry has nothing to wait for
        const reason = await ended;
        expect(timeouts.some((t) => t.reason === reason)).toBe(false);
        const again = await b.client.callTool({ name: "bugnet_start", arguments: args });
        // The cancelled call's order stays on its link, so the retry gets it and pay never runs
        expect(JSON.stringify(again)).toContain(pay.orders.step(first)!.payUrl);
        expect(payer.calls).toEqual([]);
    });

    it("pays an order once when two calls name it during its page read", async () => {
        const gw = await gateway(requirePayments());
        // A bridge with no wallet opens the order, as one before a restart did
        const free = await bridge({ gateway: gw.url, deps: { pay: devPay(gw.payments, null) } });
        const args = startArgs(await quoteId(free.client));
        const step = await free.client.callTool({ name: "bugnet_start", arguments: args });
        const { orderId, claim } = step.structuredContent as { orderId: string; claim: string };
        const payer = payingPayer(gw.payments, { delayMs: 50 });
        let release = () => {};
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        let reads = 0;
        const pay = devPay(gw.payments, payer, {
            read: async () => {
                reads += 1;
                if (reads === 1) {
                    reading();
                    await blocked;
                }
                return { state: "unpaid", expiresAt: Date.now() + 15 * 60_000, now: Date.now() };
            },
        });
        const b = await bridge({ gateway: gw.url, deps: { pay } });
        const named = { ...args, orderId, claim };
        const nextWait = holdWaits(pay.orders);
        const first = b.client.callTool({ name: "bugnet_start", arguments: named });
        await read;
        const waiting = nextWait();
        const second = b.client.callTool({ name: "bugnet_start", arguments: named });
        await waiting;
        release();
        const [one, two] = await Promise.all([first, second]);
        expect(payer.calls.map((c) => c.step.orderId)).toEqual([orderId]);
        expect((one.structuredContent as { handle: string }).handle).toBe(testHandle);
        expect((two.structuredContent as { handle: string }).handle).toBe(testHandle);
    });

    it("keeps a cancelled call's order on its link, so neither its waiter nor a named call pays it", async () => {
        const gw = await gateway(requirePayments());
        const payer = payingPayer(gw.payments);
        let first = "";
        let reading = () => {};
        const read = new Promise<void>((resolve) => {
            reading = resolve;
        });
        const pay = devPay(gw.payments, payer, {
            read: async (id: string, signal: AbortSignal) => {
                if (first === "") {
                    first = id;
                    reading();
                    await new Promise((_, reject) => {
                        signal.addEventListener("abort", () => reject(signal.reason), {
                            once: true,
                        });
                    });
                }
                return { state: "unpaid", expiresAt: Date.now() + 15 * 60_000, now: Date.now() };
            },
        });
        const b = await bridge({ gateway: gw.url, deps: { pay } });
        const args = startArgs(await quoteId(b.client));
        const cancel = new AbortController();
        const call = b.client.callTool(
            { name: "bugnet_start", arguments: args },
            { signal: cancel.signal },
        );
        await read;
        const nextWait = holdWaits(pay.orders);
        const waiting = nextWait();
        const waiter = b.client.callTool({ name: "bugnet_start", arguments: args });
        await waiting;
        cancel.abort();
        await expect(call).rejects.toThrow();
        const step = pay.orders.step(first)!;
        expect(JSON.stringify(await waiter)).toContain(step.payUrl);
        const named = await b.client.callTool({
            name: "bugnet_start",
            arguments: { ...args, orderId: step.orderId, claim: step.claim },
        });
        expect(JSON.stringify(named)).toContain(step.payUrl);
        expect(payer.calls).toEqual([]);
    });
});
