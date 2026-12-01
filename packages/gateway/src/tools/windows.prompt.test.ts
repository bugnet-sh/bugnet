// Where payment windows meet Claude Code's pay prompt, its redeem and its settling hold
import { Code } from "@connectrpc/connect";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
    PlacementState,
    type CreatePlacementRequest,
    type PackageOption,
    type PricePackageRequest,
} from "../gen/bugnet/router/v1/router_pb.ts";
import type { OrderRequest, OrderResult } from "../payments/port.ts";
import { signQuote } from "../quote.ts";
import { withClientAddress } from "../request.ts";
import { buildMcpServer } from "../server.ts";
import {
    callTool,
    fakeRouter,
    packageOption,
    placement,
    routerError,
    testConfig,
    testDeps,
    testHandle,
    testNow,
    testPayments,
    tokenClaims,
    type RouterImpl,
    type TestPayments,
} from "../testing/harness.ts";
import type { Deps } from "./common.ts";

const estimateId = "0f8b6c2e-41d7-4a3b-9c5e-7d2a1b3c4d5e";

interface Run {
    client: Client;
    deps: Deps;
    payments: TestPayments;
    prompts: string[];
    created: CreatePlacementRequest[];
    prices: number[];
}

function windowPrice(req: PricePackageRequest): PackageOption {
    if (req.minutes === 0) return packageOption(req.packageId, 50_000n);
    return packageOption(req.packageId, BigInt(req.minutes * 331), { minutes: req.minutes });
}

// The gateway as Claude Code reaches it, with a clock each pause moves on
async function run(
    o: {
        answer?: (
            p: TestPayments,
            req: OrderRequest,
            now: number,
        ) => OrderResult | Promise<OrderResult>;
        price?: (req: PricePackageRequest) => PackageOption;
        impl?: RouterImpl;
        onPrompt?: (p: TestPayments, orderId: string) => void;
    } = {},
): Promise<Run> {
    const clock = { now: testNow };
    const prompts: string[] = [];
    const created: CreatePlacementRequest[] = [];
    const prices: number[] = [];
    const answer = o.answer;
    const payments: TestPayments = testPayments(
        answer ? (req) => answer(payments, req, clock.now) : undefined,
        { requirePayment: true, now: () => clock.now },
    );
    const deps = testDeps({
        config: testConfig("[payments]\nwindows = true"),
        router: fakeRouter({
            pricePackage: (req) => {
                prices.push(req.minutes);
                return { option: (o.price ?? windowPrice)(req) };
            },
            createPlacement: (req) => {
                created.push(req);
                return { handle: testHandle, placement: placement(PlacementState.READY) };
            },
            getPlacement: () => ({ placement: placement(PlacementState.READY) }),
            ...o.impl,
        }),
        payments,
        now: () => clock.now,
        sleep: async (ms) => {
            clock.now += ms;
            await new Promise((r) => setImmediate(r));
        },
    });
    const server = buildMcpServer(deps);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client(
        { name: "test", version: "0" },
        { capabilities: { elicitation: { url: {} } } },
    );
    client.setRequestHandler("elicitation/create", async (req) => {
        const p = req.params as { url: string; message: string };
        prompts.push(p.message);
        o.onPrompt?.(payments, p.url.split("/o/")[1] ?? "");
        return { action: "accept" };
    });
    await client.connect(clientSide);
    return { client, deps, payments, prompts, created, prices };
}

function quoteId(deps: Deps): string {
    return signQuote(deps.config.secrets.quoteKey, {
        requirements: { ssh: false, preview: false, gpu: false, secrets: false },
        github: false,
        estimateId,
        expiresAt: testNow + 5 * 60_000,
    });
}

// A call as Claude Code makes it, which takes pushed URL prompts
function asClaudeCode<T>(work: () => Promise<T>): Promise<T> {
    return withClientAddress("198.51.100.20", work, true);
}

function startWindow(r: Run, minutes = 60, price = "0.01986") {
    return asClaudeCode(() =>
        callTool<Record<string, unknown>>(r.client, "bugnet_start", {
            quoteId: quoteId(r.deps),
            packageId: "small-10m",
            confirmPriceUsd: price,
            minutes,
        }),
    );
}

function withoutKey<T extends object>(o: T, key: string): T {
    return Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as T;
}

const lookups = (p: TestPayments) => p.orders.filter((o) => !("kind" in o) || !o.kind);

describe("a window bought through Claude Code's pay prompt", () => {
    it("shows the window's price in the prompt, starts it, and gives its minutes", async () => {
        const r = await run({ onPrompt: (p, id) => void p.dev.pay(id) });
        const res = await startWindow(r);
        expect(res.isError).toBe(false);
        expect(r.prompts).toEqual(["Pay $0.01986 USDC to start your Bugnet sandbox"]);
        expect(r.prices).toEqual([0, 60]);
        expect(res.structured.minutes).toBe(60);
        expect(tokenClaims(r.created[0]?.orderToken ?? "").minutes).toBe(60);
    });

    it("gives the window's minutes and price on a prompt that closed unpaid", async () => {
        const r = await run();
        const res = await startWindow(r);
        const id = (res.structured.orderId as string) ?? "";
        expect(res.isError).toBe(true);
        expect(res.structured.minutes).toBe(60);
        expect(res.structured.kind).toBe("start");
        expect(res.text).toContain("Pay $0.01986 USDC here: http://127.0.0.1:8787/o/");
        expect(res.text).toContain(`The pay prompt closed before order ${id} was paid.`);
        expect(r.created).toEqual([]);
    });

    it("refuses before any prompt when Payments does not hold the window", async () => {
        const r = await run({
            answer: (p, req) => p.dev.order(withoutKey(req, "minutes")),
        });
        const res = await startWindow(r);
        expect(res.text).toBe(
            "start: the payment service does not sell 60-minute windows yet, so nothing was " +
                "charged. Call bugnet_start without minutes for 10 min, then bugnet_extend if the " +
                "work runs over.",
        );
        expect(r.prompts).toEqual([]);
        expect(lookups(r.payments)).toEqual([]);
    });

    it("refuses before any order when the router prices other minutes", async () => {
        const r = await run({ price: (req) => packageOption(req.packageId, 50_000n) });
        const res = await startWindow(r);
        expect(res.text).toBe(
            "start: one payment for 60 min is not available yet, so nothing was charged. Call " +
                "bugnet_start without minutes for 10 min, then bugnet_extend if the work runs over.",
        );
        expect(r.prompts).toEqual([]);
        expect(r.payments.orders).toEqual([]);
    });

    it("finishes a window whose payment confirms after the prompt", async () => {
        // The prompt waits 5 min, and Payments still confirms the payment 10 s after it closes
        const confirmed = testNow + 5 * 60_000 + 10_000;
        let lateLooks = 0;
        const r = await run({
            answer: (p, req, now) => {
                if ("kind" in req && req.kind) return p.dev.order(req);
                if (now < confirmed) {
                    if (now >= testNow + 5 * 60_000) lateLooks += 1;
                    return {
                        status: "refused",
                        orderId: req.orderId,
                        reason: "settling",
                        kind: "start",
                    } as OrderResult;
                }
                if (req.orderId) p.dev.pay(req.orderId);
                return p.dev.order(req);
            },
        });
        const res = await startWindow(r);
        expect(r.prompts).toEqual(["Pay $0.01986 USDC to start your Bugnet sandbox"]);
        // Settling answers came after the prompt closed, so redeemOrder's settle loop finished it
        expect(lateLooks).toBeGreaterThan(0);
        expect(res.isError).toBe(false);
        expect(res.structured.minutes).toBe(60);
        expect(tokenClaims(r.created[0]?.orderToken ?? "").minutes).toBe(60);
    });
});

describe("bugnet_redeem of a windowed order in Claude Code", () => {
    it("prompts again with the window's price and starts the window", async () => {
        const r = await run({ onPrompt: (p, id) => void p.dev.pay(id) });
        const step = await callTool<{ orderId: string; claim: string; minutes?: number }>(
            r.client,
            "bugnet_start",
            {
                quoteId: quoteId(r.deps),
                packageId: "small-10m",
                confirmPriceUsd: "0.01986",
                minutes: 60,
            },
        );
        expect(step.structured.minutes).toBe(60);
        const id = step.structured.orderId;
        const res = await asClaudeCode(() =>
            callTool<Record<string, unknown>>(r.client, "bugnet_redeem", {
                orderId: id,
                claim: step.structured.claim,
                quoteId: quoteId(r.deps),
            }),
        );
        expect(r.prompts).toEqual(["Pay $0.01986 USDC to start your Bugnet sandbox"]);
        expect(res.isError).toBe(false);
        expect(res.structured.minutes).toBe(60);
        expect(tokenClaims(r.created[0]?.orderToken ?? "").minutes).toBe(60);
    });

    it("gives the window's minutes while the redeemed order is still unpaid", async () => {
        const r = await run();
        const step = await callTool<{ orderId: string; claim: string }>(r.client, "bugnet_start", {
            quoteId: quoteId(r.deps),
            packageId: "small-10m",
            confirmPriceUsd: "0.01986",
            minutes: 60,
        });
        const res = await asClaudeCode(() =>
            callTool<Record<string, unknown>>(r.client, "bugnet_redeem", {
                orderId: step.structured.orderId,
                claim: step.structured.claim,
                quoteId: quoteId(r.deps),
            }),
        );
        expect(r.prompts).toEqual(["Pay $0.01986 USDC to start your Bugnet sandbox"]);
        expect(res.isError).toBe(true);
        expect(res.structured.minutes).toBe(60);
    });
});

describe("bugnet_extend through Claude Code's pay prompt", () => {
    it("keeps reason exceeds_lifetime when the router refuses the paid extension", async () => {
        const r = await run({
            onPrompt: (p, id) => void p.dev.pay(id),
            impl: {
                checkExtendPlacement: () => ({
                    placement: placement(PlacementState.READY),
                    package: packageOption("more-10m", 40_000n),
                }),
                extendPlacement() {
                    throw routerError(Code.FailedPrecondition, "EXCEEDS_LIFETIME");
                },
            },
        });
        const res = await asClaudeCode(() =>
            callTool<Record<string, unknown>>(r.client, "bugnet_extend", {
                handle: testHandle,
                packageId: "more-10m",
                confirmPriceUsd: "0.04",
            }),
        );
        expect(r.prompts).toEqual(["Pay $0.04 USDC to add time to your Bugnet sandbox"]);
        expect(res.isError).toBe(true);
        expect(res.structured.reason).toBe("exceeds_lifetime");
        expect(res.structured.refusal).toBe("abandoned");
    });
});
