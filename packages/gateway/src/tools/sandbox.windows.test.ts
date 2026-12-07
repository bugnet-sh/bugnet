import { Code } from "@connectrpc/connect";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
    PlacementState,
    type CreatePlacementRequest,
    type PackageOption,
    type PricePackageRequest,
} from "../gen/bugnet/router/v1/router_pb.ts";
import type { OrderRequest, OrderResult } from "../payments/port.ts";
import { signQuote, type QuoteClaims } from "../quote.ts";
import { withClientAddress } from "../request.ts";
import {
    callTool,
    connectTools,
    fakeRouter,
    packageOption,
    placement,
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
    testX402Index,
    tokenClaims,
    type RouterImpl,
    type TestPayments,
} from "../testing/harness.ts";
import type { Deps } from "./common.ts";

const estimateId = "0f8b6c2e-41d7-4a3b-9c5e-7d2a1b3c4d5e";
const on = "[payments]\nwindows = true";

interface Seen {
    prices: PricePackageRequest[];
    create?: CreatePlacementRequest;
}

// A window router prices W minutes at 331 micros a minute and echoes the minutes it priced
function windowPrice(req: PricePackageRequest): PackageOption {
    if (req.minutes === 0) {
        return packageOption(req.packageId, 50_000n, { maxWindowMinutes: 120 });
    }
    return packageOption(req.packageId, BigInt(req.minutes * 331), {
        minutes: req.minutes,
        maxWindowMinutes: 120,
    });
}

function router(seen: Seen, price: (req: PricePackageRequest) => PackageOption): RouterImpl {
    return {
        pricePackage: (req) => {
            seen.prices.push(req);
            return { option: price(req) };
        },
        createPlacement: (req) => {
            seen.create = req;
            return { handle: testHandle, placement: placement(PlacementState.READY) };
        },
        getPlacement: () => ({ placement: placement(PlacementState.READY) }),
    };
}

interface Setup {
    client: Client;
    deps: Deps;
    payments: TestPayments;
    seen: Seen;
}

async function setup(
    o: {
        toml?: string;
        price?: (req: PricePackageRequest) => PackageOption;
        impl?: RouterImpl;
        payments?: TestPayments;
        x402?: boolean;
    } = {},
): Promise<Setup> {
    const seen: Seen = { prices: [] };
    const payments = o.payments ?? testPayments();
    const deps = testDeps({
        config: testConfig(`${o.x402 ? "[x402]\nenabled = true\n" : ""}${o.toml ?? on}`),
        router: fakeRouter({
            ...router(seen, o.price ?? windowPrice),
            ...(o.x402 ? { checkX402: () => ({}), enableX402: () => ({ services: [] }) } : {}),
            ...o.impl,
        }),
        payments,
        ...(o.x402
            ? {
                  x402Fetch: sellerFetch({
                      [testChatUrl]: { payTo: testPayTo, amountMicros: 10_000 },
                  }),
                  x402Index: testX402Index(),
              }
            : {}),
    });
    return { client: await connectTools(deps), deps, payments, seen };
}

function signed(deps: Deps, claims: Partial<QuoteClaims> = {}): string {
    return signQuote(deps.config.secrets.quoteKey, {
        requirements: { ssh: false, preview: false, gpu: false, secrets: false },
        github: false,
        estimateId,
        expiresAt: testNow + 5 * 60_000,
        ...claims,
    });
}

const start = (deps: Deps, p: Record<string, unknown> = {}) => ({
    quoteId: signed(deps),
    packageId: "small-10m",
    confirmPriceUsd: "0.05",
    ...p,
});

const notYet = (w: number) =>
    `start: one payment for ${w} min is not available yet, so nothing was charged. Call ` +
    "bugnet_start without minutes for 10 min, then bugnet_extend if the work runs over.";

type Props = Record<string, { description?: string; type?: string; maximum?: number }>;

async function startProps(client: Client): Promise<Props> {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "bugnet_start");
    return (t?.inputSchema as { properties: Props }).properties;
}

describe("bugnet_start while payment windows are off", () => {
    it("starts as before whatever minutes it is given, as main does", async () => {
        for (const minutes of [undefined, 5, 10, 60]) {
            const { client, deps, payments, seen } = await setup({ toml: "" });
            const args = start(deps, minutes === undefined ? {} : { minutes });
            const r = await callTool(client, "bugnet_start", args, { toolUseId: "toolu_off_1" });
            expect(r.isError, String(minutes)).toBe(false);
            expect(seen.prices).toHaveLength(1);
            expect(seen.prices[0]?.minutes).toBe(0);
            expect(payments.orders).toEqual([
                {
                    kind: "start",
                    packageId: "small-10m",
                    amountMicros: 50_000,
                    description: "Bugnet sandbox 2 vCPU / 2 GiB, 10 min",
                    idempotencyKey: "toolu_off_1",
                },
            ]);
            expect(tokenClaims(seen.create?.orderToken ?? "")).not.toHaveProperty("minutes");
            expect(r.structured).not.toHaveProperty("minutes");
        }
    });

    it("lists the tools exactly as main 5dc25ca, with no minutes field and no window", async () => {
        for (const toml of ["", "[x402]\nenabled = true\n[tools]\nssh = true"]) {
            const { client } = await setup({ toml });
            const { tools } = await client.listTools();
            expect(JSON.stringify(tools)).not.toMatch(/window|"minutes"/i);
            const props = Object.keys(
                (
                    tools.find((t) => t.name === "bugnet_start")?.inputSchema as {
                        properties: object;
                    }
                ).properties,
            );
            expect(props).toEqual([
                "quoteId",
                "packageId",
                "confirmPriceUsd",
                "orderId",
                "claim",
                "payment",
                "x402",
            ]);
            const props2 = await startProps(client);
            expect(props2.confirmPriceUsd?.description).toBe(
                "The package price you told the user as quoted, shown in the approval prompt",
            );
        }
    });
});

describe("bugnet_start with payment windows", () => {
    it("rounds minutes up, prices the window and orders it in one payment", async () => {
        const { client, deps, payments, seen } = await setup();
        const r = await callTool<{ handle: string }>(
            client,
            "bugnet_start",
            start(deps, { minutes: 45, confirmPriceUsd: "0.01655" }),
            { toolUseId: "toolu_window_1" },
        );
        expect(r.isError).toBe(false);
        expect(r.structured.handle).toBe(testHandle);
        expect(seen.prices).toEqual([
            expect.objectContaining({ packageId: "small-10m", estimateId, minutes: 0 }),
            expect.objectContaining({ packageId: "small-10m", estimateId, minutes: 50 }),
        ]);
        expect(payments.orders).toEqual([
            {
                kind: "start",
                packageId: "small-10m",
                amountMicros: 16_550,
                description: "Bugnet sandbox 2 vCPU / 2 GiB, 50 min",
                minutes: 50,
                idempotencyKey: "toolu_window_1",
            },
        ]);
        expect(tokenClaims(seen.create?.orderToken ?? "")).toEqual(
            expect.objectContaining({ amount_micros: 16_550, minutes: 50 }),
        );
    });

    // The package's own 10-minute window needs no second price and no minutes on the order
    it.each([
        [1, 10],
        [10, 10],
    ])("rounds %i minutes up to a %i-minute start", async (minutes) => {
        const { client, deps, payments, seen } = await setup();
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes, confirmPriceUsd: "0.05" }),
        );
        expect(r.isError).toBe(false);
        const order = payments.orders[0] as OrderRequest;
        expect(seen.prices.map((p) => p.minutes)).toEqual([0]);
        expect(order).not.toHaveProperty("minutes");
        expect(order.description).toBe("Bugnet sandbox 2 vCPU / 2 GiB, 10 min");
    });

    it.each([
        [11, 20],
        [60, 60],
        [61, 70],
    ])("rounds %i minutes up to a %i-minute start", async (minutes, w) => {
        const { client, deps, payments, seen } = await setup();
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes, confirmPriceUsd: String((w * 331) / 1e6) }),
        );
        expect(r.isError).toBe(false);
        const order = payments.orders[0] as OrderRequest;
        expect(seen.prices.map((p) => p.minutes)).toEqual([0, w]);
        expect(order.minutes).toBe(w);
        expect(order.description).toBe(`Bugnet sandbox 2 vCPU / 2 GiB, ${w} min`);
    });

    it("rounds to a package's own minutes, not to ten", async () => {
        const thirty = (req: PricePackageRequest) =>
            req.minutes === 0
                ? packageOption(req.packageId, 120_000n, { minutes: 30 })
                : packageOption(req.packageId, 300_000n, { minutes: req.minutes });
        const { client, deps, payments, seen } = await setup({ price: thirty });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { packageId: "small-30m", minutes: 40, confirmPriceUsd: "0.30" }),
        );
        expect(r.isError).toBe(false);
        expect(seen.prices.map((p) => p.minutes)).toEqual([0, 60]);
        expect(payments.orders[0]?.minutes).toBe(60);
    });

    it("names the window's price when confirmPriceUsd is the package's", async () => {
        const { client, deps, payments } = await setup();
        for (const price of ["0.05", "0.0165", "0.016551"]) {
            const r = await callTool(
                client,
                "bugnet_start",
                start(deps, { minutes: 50, confirmPriceUsd: price }),
            );
            expect(r.isError).toBe(true);
            expect(r.text).toBe(
                "small-10m for 50 min costs $0.01655, tell the user that price and pass it as " +
                    "confirmPriceUsd.",
            );
        }
        expect(payments.orders).toEqual([]);
    });

    it("refuses to start when the router prices the package's own minutes instead", async () => {
        const old = (req: PricePackageRequest) => packageOption(req.packageId, 50_000n);
        const { client, deps, payments, seen } = await setup({ price: old });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 60 }));
        expect(r.isError).toBe(true);
        expect(r.text).toBe(notYet(60));
        expect(seen.prices.map((p) => p.minutes)).toEqual([0, 60]);
        expect(seen.create).toBeUndefined();
        expect(payments.orders).toEqual([]);
    });

    it("refuses a window on a router without PricePackage", async () => {
        const seen: Seen = { prices: [] };
        const { client, deps, payments } = await setup({
            impl: {
                pricePackage() {
                    throw routerError(Code.Unimplemented);
                },
                estimate: () => ({ options: [packageOption("small-10m", 50_000n)] }),
                createPlacement: (req) => {
                    seen.create = req;
                    return { handle: testHandle, placement: placement(PlacementState.READY) };
                },
            },
        });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 30 }));
        expect(r.text).toBe(notYet(30));
        expect(seen.create).toBeUndefined();
        expect(payments.orders).toEqual([]);
    });

    it("names the longest window when no server can take the one asked for", async () => {
        const lifetime = (req: PricePackageRequest) =>
            req.minutes === 0
                ? packageOption(req.packageId, 50_000n, { maxWindowMinutes: 110 })
                : packageOption(req.packageId, 0n, {
                      available: false,
                      unavailableReason: "exceeds_lifetime",
                      maxWindowMinutes: 110,
                  });
        const { client, deps, payments } = await setup({ price: lifetime });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 120 }));
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
            "start: no server can take 120 min of small-10m now. The longest window is 110 min, " +
                "so pass minutes 110 or less. Nothing was charged.",
        );
        expect(r.structured).toEqual({ message: r.text, maxWindowMinutes: 110 });
        expect(payments.orders).toEqual([]);
    });

    it("says no server can take a window when the longest window is 0", async () => {
        const none = (req: PricePackageRequest) =>
            req.minutes === 0
                ? packageOption(req.packageId, 50_000n)
                : packageOption(req.packageId, 0n, {
                      available: false,
                      unavailableReason: "exceeds_lifetime",
                      maxWindowMinutes: 0,
                  });
        const { client, deps, payments } = await setup({ price: none });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 60 }));
        expect(r.text).toBe(
            "start: no server can take a window of small-10m now, so nothing was charged. Try " +
                "again in a minute.",
        );
        expect(r.text).not.toMatch(/0 min/);
        expect(r.structured).toEqual({ message: r.text, maxWindowMinutes: 0 });
        expect(payments.orders).toEqual([]);
    });

    // Payments with its minutes switch off, which would still sell a 10-minute order
    function minutesOff(): TestPayments {
        const p: TestPayments = testPayments((req): Promise<OrderResult> | OrderResult =>
            "minutes" in req && req.minutes !== undefined
                ? { status: "refused", reason: "minutes_not_enabled" }
                : p.dev.order(req),
        );
        return p;
    }

    it("says windows are not open yet when Payments refuses the minutes, and never retries", async () => {
        const payments = minutesOff();
        const { client, deps, seen } = await setup({ payments });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        expect(r.isError).toBe(true);
        expect(r.text).toBe(notYet(60));
        expect(r.structured).toEqual({});
        // The user approved the window's price, so no 10-minute order is made in its place
        expect(payments.orders).toEqual([expect.objectContaining({ minutes: 60 })]);
        expect(seen.create).toBeUndefined();
    });

    it("never retries a refused window as a 10-minute order on the x402 path either", async () => {
        const payments = minutesOff();
        const { client, deps, seen } = await setup({ payments, x402: true });
        const r = await callTool(client, "bugnet_start", {
            quoteId: signed(deps, {
                requirements: { ssh: false, preview: false, gpu: false, secrets: true },
            }),
            packageId: "small-10m",
            minutes: 60,
            confirmPriceUsd: "1.02286",
            x402: { allowanceUsd: "1.00", services: [testChatLine] },
        });
        expect(r.text).toBe(notYet(60));
        expect(payments.orders).toEqual([expect.objectContaining({ minutes: 60 })]);
        expect(seen.create).toBeUndefined();
    });

    it("never says nothing was charged when the refusal names an order", async () => {
        const payments = testPayments(() => ({
            status: "refused",
            orderId: "ord_w",
            reason: "minutes_not_enabled",
        }));
        const { client, deps } = await setup({ payments });
        const r = await callTool(client, "bugnet_start", {
            ...start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            orderId: "ord_w",
        });
        expect(r.isError).toBe(true);
        expect(r.text).not.toMatch(/nothing was charged/);
        expect(r.text).toMatch(/^payment refused: minutes_not_enabled\. Order ord_w buys more/);
        expect(payments.orders).toHaveLength(1);
    });

    it("words a paid order's minutes refusal without saying nothing was charged", async () => {
        const payments = testPayments(() => ({
            status: "refused",
            orderId: "ord_w",
            reason: "minutes_not_enabled",
        }));
        const { client, deps } = await setup({ payments });
        const r = await callTool(client, "bugnet_start", {
            ...start(deps, { minutes: 60 }),
            orderId: "ord_w",
            claim: "C".repeat(43),
        });
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
            "payment refused: minutes_not_enabled. Order ord_w buys more minutes in one payment " +
                "than this server sells now. If it was paid, it is refunded automatically, so do " +
                "not pay it again. Call bugnet_start without minutes or orderId once the user " +
                "agrees to its price, then bugnet_extend if the work runs over.",
        );
        expect(payments.orders).toEqual([{ orderId: "ord_w", claim: "C".repeat(43) }]);
    });

    it("adds the window to the x402 total and names it in the refusal", async () => {
        const { client, deps, payments } = await setup({ x402: true });
        const quoteId = signed(deps, {
            requirements: { ssh: false, preview: false, gpu: false, secrets: true },
        });
        const args = {
            quoteId,
            packageId: "small-10m",
            minutes: 60,
            x402: { allowanceUsd: "1.00", services: [testChatLine] },
        };
        const wrong = await callTool(client, "bugnet_start", {
            ...args,
            confirmPriceUsd: "1.053",
        });
        expect(wrong.text).toBe(
            "start: small-10m for 60 min costs $0.01986, and with the $1.00 allowance and the " +
                "one-time $0.003 fee the total is $1.02286. Tell the user that total and pass it " +
                "as confirmPriceUsd.",
        );
        expect(payments.orders).toEqual([]);
        const r = await callTool(client, "bugnet_start", { ...args, confirmPriceUsd: "1.02286" });
        expect(r.isError).toBe(false);
        expect(payments.orders).toEqual([
            expect.objectContaining({
                amountMicros: 1_022_860,
                allowanceMicros: 1_000_000,
                feeMicros: 3_000,
                minutes: 60,
                description: "Bugnet sandbox 2 vCPU / 2 GiB, 60 min",
            }),
        ]);
    });

    it("asks for the estimate up to the longest window and names the window's price", async () => {
        const { client } = await setup();
        const props = await startProps(client);
        expect(props.minutes).toEqual(expect.objectContaining({ type: "integer", maximum: 1440 }));
        expect(props.minutes?.description).toBe(
            "Paid minutes for this start, your estimate of the work up to the longest window, " +
                "rounded up to the package's minutes. One payment buys them all, and " +
                "confirmPriceUsd is then the window's price. Stopping early refunds nothing, so " +
                "pass your best estimate, not a padded one",
        );
        expect(props.confirmPriceUsd?.description).toBe(
            "The package price you told the user as quoted, or the window's price when you " +
                "pass minutes, shown in the approval prompt",
        );
        const { tools } = await client.listTools();
        expect(tools.find((t) => t.name === "bugnet_start")?.description).toMatch(
            /^Starts a cloud sandbox from a quote and charges the package price, or the window's price when you pass minutes, in USDC\. /,
        );
    });

    it("prices the window in the x402 texts while windows are on", async () => {
        const { client } = await setup({ x402: true });
        const props = (await startProps(client)) as Record<
            string,
            { description?: string; properties?: Record<string, { description?: string }> }
        >;
        expect(props.x402?.description).toBe(
            "Only when a missing key is already known and the user agreed to the allowance, each " +
                "service and the total. confirmPriceUsd then includes the package price, or the " +
                "window's price when you pass minutes, the allowance and a one-time $0.003 fee",
        );
        expect(props.minutes?.description).toBe(
            "Paid minutes for this start, your estimate of the work up to the longest window, " +
                "rounded up to the package's minutes. One payment buys them all, and " +
                "confirmPriceUsd is then the window's price, plus the allowance and fee with " +
                "x402. Stopping early refunds nothing, so pass your best estimate, not a padded one",
        );
    });

    it("keeps the x402 texts and the start description while windows are off", async () => {
        const off = await setup({ x402: true, toml: "" });
        const { tools } = await off.client.listTools();
        const start = tools.find((t) => t.name === "bugnet_start");
        expect(start?.description).toMatch(
            /^Starts a cloud sandbox from a quote and charges the package price in USDC\. /,
        );
        const props = start?.inputSchema.properties as Record<string, { description?: string }>;
        expect(props.x402?.description).toBe(
            "Only when a missing key is already known and the user agreed to the allowance, each " +
                "service and the total. confirmPriceUsd then includes the package, the allowance " +
                "and a one-time $0.003 fee",
        );
    });
});

function withoutKey<T extends object>(o: T, key: string): T {
    return Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as T;
}

// Payments below the order-minutes release drops minutes from the request and never echoes them
function withoutMinutes(requirePayment: boolean): TestPayments {
    const p: TestPayments = testPayments(
        async (req): Promise<OrderResult> => {
            return p.dev.order(withoutKey(req, "minutes"));
        },
        { requirePayment },
    );
    return p;
}

const echoMissing = (w: number) =>
    `start: the payment service does not sell ${w}-minute windows yet, so nothing was charged. ` +
    "Call bugnet_start without minutes for 10 min, then bugnet_extend if the work runs over.";
const paidMissing = (id: string, w: number) =>
    `start: order ${id} was paid, but the payment service does not sell ${w}-minute windows ` +
    "yet, so it starts nothing and its payment is refunded automatically. Do not pay it again. " +
    "Call bugnet_start without minutes once the user agrees to its price, then bugnet_extend if " +
    "the work runs over.";
const unconfirmed =
    "start: the payment was sent, but Bugnet could not confirm it. Call bugnet_start again with " +
    "the same arguments and payment in a minute, and do not pay again.";

describe("bugnet_start fails closed when the window is not what Payments holds", () => {
    it("refuses before any payment step when Payments does not echo the window", async () => {
        const payments = withoutMinutes(true);
        const { client, deps, seen } = await setup({ payments });
        const r = await callTool(client, "bugnet_start", {
            ...start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        });
        expect(r.isError).toBe(true);
        expect(r.text).toBe(echoMissing(60));
        expect(r.text).not.toMatch(/pay\.|127\.0\.0\.1|x402Version/);
        expect(r.structured).toEqual({});
        expect(seen.create).toBeUndefined();
    });

    // A Payments that echoes another window than the one ordered
    function echoing(minutes: number, requirePayment: boolean): TestPayments {
        const p: TestPayments = testPayments(
            async (req): Promise<OrderResult> => {
                const r = await p.dev.order(req);
                return r.status === "payment_required" || r.status === "paid"
                    ? ({ ...r, minutes } as OrderResult)
                    : r;
            },
            { requirePayment },
        );
        return p;
    }

    it("refuses a payment step that echoes another window", async () => {
        const payments = echoing(30, true);
        const { client, deps, seen } = await setup({ payments });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        expect(r.isError).toBe(true);
        expect(r.text).toBe(echoMissing(60));
        expect(r.structured).toEqual({});
        expect(seen.create).toBeUndefined();
    });

    it("abandons a paid answer that echoes another window", async () => {
        const payments = echoing(30, false);
        const { client, deps, seen } = await setup({ payments });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            { toolUseId: "toolu_window_other" },
        );
        expect(r.text).toBe(paidMissing("toolu_window_other", 60));
        expect(payments.abandoned).toEqual([
            { orderId: "toolu_window_other", reason: "window_not_held" },
        ]);
        expect(seen.create).toBeUndefined();
    });

    it("refuses the x402 path's payment step the same way", async () => {
        const payments = withoutMinutes(true);
        const { client, deps } = await setup({ payments, x402: true });
        const r = await callTool(client, "bugnet_start", {
            quoteId: signed(deps, {
                requirements: { ssh: false, preview: false, gpu: false, secrets: true },
            }),
            packageId: "small-10m",
            minutes: 60,
            confirmPriceUsd: "1.02286",
            x402: { allowanceUsd: "1.00", services: [testChatLine] },
        });
        expect(r.text).toBe(echoMissing(60));
        expect(r.text).not.toMatch(/x402Version/);
    });

    it("abandons a paid order that lost its window and starts nothing", async () => {
        const payments = withoutMinutes(false);
        const { client, deps, seen } = await setup({ payments });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            { toolUseId: "toolu_window_lost" },
        );
        expect(r.isError).toBe(true);
        expect(r.text).toBe(paidMissing("toolu_window_lost", 60));
        expect(r.structured).toEqual({
            message: r.text,
            orderId: "toolu_window_lost",
            refusal: "abandoned",
        });
        expect(payments.abandoned).toEqual([
            { orderId: "toolu_window_lost", reason: "window_not_held" },
        ]);
        expect(seen.create).toBeUndefined();
    });

    it("checks the paid answer behind a pay prompt too", async () => {
        const p: TestPayments = testPayments(
            async (req): Promise<OrderResult> => {
                if ("kind" in req && req.kind !== undefined) return p.dev.order(req);
                // Payments rolled back while the user paid, so the paid answer has no window
                if (req.orderId !== undefined) p.dev.pay(req.orderId);
                const r = await p.dev.order(req);
                if (r.status !== "paid") return r;
                return withoutKey(r, "minutes");
            },
            { requirePayment: true },
        );
        const { client, deps, seen } = await setup({ payments: p });
        const r = await withClientAddress(
            "198.51.100.9",
            () =>
                callTool(
                    client,
                    "bugnet_start",
                    start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
                ),
            true,
        );
        const id = p.orders.find((o) => o.orderId !== undefined)?.orderId ?? "";
        expect(r.isError).toBe(true);
        expect(r.text).toBe(paidMissing(id, 60));
        expect(p.abandoned).toEqual([{ orderId: id, reason: "window_not_held" }]);
        expect(seen.create).toBeUndefined();
    });

    it("starts a window whose payment step and paid answer both hold it", async () => {
        const payments = testPayments(undefined, { requirePayment: true });
        const { client, deps, seen } = await setup({ payments });
        const step = await callTool<{ orderId: string; claim: string }>(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        expect(step.isError).toBe(true);
        expect(step.text).toMatch(/Reply to the user now, as text, with exactly this line:/);
        payments.dev.pay(step.structured.orderId);
        const r = await callTool(client, "bugnet_redeem", {
            orderId: step.structured.orderId,
            claim: step.structured.claim,
            quoteId: signed(deps),
        });
        expect(r.isError).toBe(false);
        expect(tokenClaims(seen.create?.orderToken ?? "").minutes).toBe(60);
    });

    it("gives the window's minutes in the payment step and the redeem answers", async () => {
        const payments = testPayments(undefined, { requirePayment: true });
        const { client, deps } = await setup({ payments });
        const step = await callTool<{ orderId: string; claim: string; minutes?: number }>(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        expect(step.structured.minutes).toBe(60);
        const redeem = { orderId: step.structured.orderId, claim: step.structured.claim };
        const unpaid = await callTool<{ minutes?: number }>(client, "bugnet_redeem", {
            ...redeem,
            quoteId: signed(deps),
        });
        expect(unpaid.isError).toBe(true);
        expect(unpaid.structured.minutes).toBe(60);
        payments.dev.pay(step.structured.orderId);
        const paid = await callTool<{ minutes?: number; handle: string }>(client, "bugnet_redeem", {
            ...redeem,
            quoteId: signed(deps),
        });
        expect(paid.isError).toBe(false);
        expect(paid.structured.minutes).toBe(60);
        const plain = await callTool<Record<string, unknown>>(client, "bugnet_start", start(deps));
        expect(plain.structured).not.toHaveProperty("minutes");
        payments.dev.pay(plain.structured.orderId as string);
        const started = await callTool<Record<string, unknown>>(client, "bugnet_redeem", {
            orderId: plain.structured.orderId,
            claim: plain.structured.claim,
            quoteId: signed(deps),
        });
        expect(started.isError).toBe(false);
        expect(started.structured).not.toHaveProperty("minutes");
    });

    it.each([
        [
            "no server for the window",
            {
                price: (req: PricePackageRequest) =>
                    req.minutes === 0
                        ? packageOption(req.packageId, 50_000n)
                        : packageOption(req.packageId, 0n, {
                              available: false,
                              unavailableReason: "exceeds_lifetime",
                              maxWindowMinutes: 40,
                          }),
            },
        ],
        [
            "an old router",
            { price: (req: PricePackageRequest) => packageOption(req.packageId, 50_000n) },
        ],
        [
            "a window the router calls invalid",
            {
                impl: {
                    pricePackage: (req: PricePackageRequest) => {
                        if (req.minutes > 0)
                            throw routerError(Code.InvalidArgument, "WINDOW_INVALID");
                        return { option: packageOption(req.packageId, 50_000n) };
                    },
                },
            },
        ],
    ])("never says nothing was charged with a payment carried, on %s", async (_n, o) => {
        const { client, deps, payments } = await setup(o);
        const r = await callTool(client, "bugnet_start", {
            ...start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            payment: { x402Version: 2 },
        });
        expect(r.text).toBe(unconfirmed);
        expect(payments.orders).toEqual([]);
    });

    it("never says nothing was charged when a carried payment meets a missing echo", async () => {
        const { client, deps } = await setup({ payments: withoutMinutes(true) });
        const r = await callTool(client, "bugnet_start", {
            ...start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            payment: { x402Version: 2 },
        });
        expect(r.text).not.toMatch(/nothing was charged/);
    });
});

describe("bugnet_start and the router's window answers", () => {
    it("words PricePackage's WINDOW_INVALID plainly", async () => {
        const { client, deps, payments } = await setup({
            impl: {
                pricePackage: (req) => {
                    if (req.minutes > 0) throw routerError(Code.InvalidArgument, "WINDOW_INVALID");
                    return { option: packageOption(req.packageId, 50_000n) };
                },
            },
        });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 60 }));
        expect(r.text).toBe(
            "start: small-10m sells no 60-minute window, so nothing was charged. Call " +
                "bugnet_start without minutes for 10 min, then bugnet_extend if the work runs over.",
        );
        expect(payments.orders).toEqual([]);
    });

    it("never takes a window price of 0 as a price", async () => {
        const free = (req: PricePackageRequest) =>
            req.minutes === 0
                ? packageOption(req.packageId, 50_000n)
                : packageOption(req.packageId, 0n, { minutes: req.minutes });
        const { client, deps, payments } = await setup({ price: free });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0" }),
        );
        expect(r.text).toBe(notYet(60));
        expect(payments.orders).toEqual([]);
    });

    const createRefused = (reason: string, code: Code, meta: Record<string, string>) => ({
        createPlacement: () => {
            throw routerError(code, reason, { metadata: meta });
        },
    });

    it.each([
        ["EXCEEDS_LIFETIME", Code.FailedPrecondition],
        ["WINDOW_INVALID", Code.InvalidArgument],
    ])("says a window the router refused at start is refunded, on %s", async (reason, code) => {
        const { client, deps, payments } = await setup({
            impl: createRefused(reason, code, {
                package_id: "small-10m",
                minutes: "60",
                max_window_minutes: "40",
            }),
        });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            { toolUseId: "toolu_refused_window" },
        );
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
            "start: the 60-minute window of order toolu_refused_window could not start, so its " +
                "payment is refunded automatically. Do not pay it again. The longest window now " +
                "is 40 min, so call bugnet_start with minutes 40 or less once the user agrees to " +
                "its price.",
        );
        expect(r.structured).toEqual({
            message: r.text,
            orderId: "toolu_refused_window",
            refusal: "abandoned",
            maxWindowMinutes: 40,
        });
        // The router recorded it failed and refunds it, so nothing is abandoned on top
        expect(payments.abandoned).toEqual([]);
    });

    it.each([
        ["EXCEEDS_LIFETIME", Code.FailedPrecondition],
        ["WINDOW_INVALID", Code.InvalidArgument],
    ])("never names a longest window of 0 min, on %s", async (reason, code) => {
        const { client, deps, payments } = await setup({
            impl: createRefused(reason, code, {
                package_id: "small-10m",
                minutes: "60",
                max_window_minutes: "0",
            }),
        });
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
            { toolUseId: "toolu_no_window" },
        );
        expect(r.text).toBe(
            "start: the 60-minute window of order toolu_no_window could not start, so its " +
                "payment is refunded automatically. Do not pay it again. No server can take a " +
                "window of small-10m now, so call bugnet_start again without orderId in a " +
                "minute, once the user agrees to its price.",
        );
        expect(r.text).not.toMatch(/0 min/);
        expect(r.structured).toEqual({
            message: r.text,
            orderId: "toolu_no_window",
            refusal: "abandoned",
            maxWindowMinutes: 0,
        });
        expect(payments.abandoned).toEqual([]);
    });

    it("says the same on bugnet_redeem, and when no window is free", async () => {
        const payments = testPayments(undefined, { requirePayment: true });
        const { client, deps } = await setup({
            payments,
            impl: createRefused("EXCEEDS_LIFETIME", Code.FailedPrecondition, {
                minutes: "60",
                max_window_minutes: "0",
            }),
        });
        const step = await callTool<{ orderId: string; claim: string }>(
            client,
            "bugnet_start",
            start(deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        const id = step.structured.orderId;
        payments.dev.pay(id);
        const r = await callTool(client, "bugnet_redeem", {
            orderId: id,
            claim: step.structured.claim,
            quoteId: signed(deps),
        });
        expect(r.text).toBe(
            `start: the 60-minute window of order ${id} could not start, so its payment is ` +
                "refunded automatically. Do not pay it again. No server can take a window now, " +
                "so call bugnet_start again without orderId in a minute, once the user agrees " +
                "to its price.",
        );
        expect(r.structured).toEqual({
            message: r.text,
            orderId: id,
            refusal: "abandoned",
            maxWindowMinutes: 0,
        });
    });

    it("names the window when its price changed, and only for a window", async () => {
        const meta = { price_micros: "25000", package_id: "small-10m", minutes: "60" };
        const changed = createRefused("PRICE_CHANGED", Code.FailedPrecondition, meta);
        const win = await setup({ impl: changed });
        const r = await callTool(
            win.client,
            "bugnet_start",
            start(win.deps, { minutes: 60, confirmPriceUsd: "0.01986" }),
        );
        expect(r.text).toBe(
            "start: the price of the 60-minute window of small-10m changed to $0.025, so this " +
                "order is refunded. Call bugnet_quote again for the new price.",
        );
        const plain = await setup({
            impl: createRefused("PRICE_CHANGED", Code.FailedPrecondition, {
                ...meta,
                minutes: "10",
            }),
        });
        const p = await callTool(plain.client, "bugnet_start", start(plain.deps));
        expect(p.text).toBe(
            "start: the price of small-10m changed to $0.025, so this order is refunded. Call " +
                "bugnet_quote again for the new price.",
        );
    });
});
