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

const offText =
    "start: this server sells 10 min per payment now, so nothing was charged. Call " +
    "bugnet_start without minutes, then bugnet_extend if the work runs over.";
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
    it("starts as before when minutes is left out or within the package", async () => {
        for (const minutes of [undefined, 5, 10]) {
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
        }
    });

    it("says the server sells the package's own minutes for a longer ask", async () => {
        const { client, deps, payments, seen } = await setup({ toml: "" });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 60 }));
        expect(r.isError).toBe(true);
        expect(r.text).toBe(offText);
        expect(seen.prices.map((p) => p.minutes)).toEqual([0]);
        expect(payments.orders).toEqual([]);
    });

    it("takes minutes but describes neither it nor a window", async () => {
        const { client } = await setup({ toml: "" });
        const props = await startProps(client);
        expect(props.minutes).toBeDefined();
        expect(props.minutes?.description).toBeUndefined();
        expect(props.confirmPriceUsd?.description).toBe(
            "The package price you told the user as quoted, shown in the approval prompt",
        );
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

    it.each([
        [1, 10],
        [10, 10],
        [11, 20],
        [60, 60],
        [61, 70],
    ])("rounds %i minutes up to a %i-minute start", async (minutes, w) => {
        const { client, deps, payments, seen } = await setup();
        const price = w === 10 ? "0.05" : String((w * 331) / 1e6);
        const r = await callTool(
            client,
            "bugnet_start",
            start(deps, { minutes, confirmPriceUsd: price }),
        );
        expect(r.isError).toBe(false);
        const order = payments.orders[0] as OrderRequest;
        if (w === 10) {
            expect(seen.prices.map((p) => p.minutes)).toEqual([0]);
            expect(order).not.toHaveProperty("minutes");
            expect(order.description).toBe("Bugnet sandbox 2 vCPU / 2 GiB, 10 min");
        } else {
            expect(seen.prices.map((p) => p.minutes)).toEqual([0, w]);
            expect(order.minutes).toBe(w);
            expect(order.description).toBe(`Bugnet sandbox 2 vCPU / 2 GiB, ${w} min`);
        }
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

    it("calls the package busy when no server is free for any window", async () => {
        const none = (req: PricePackageRequest) =>
            req.minutes === 0
                ? packageOption(req.packageId, 50_000n)
                : packageOption(req.packageId, 0n, {
                      available: false,
                      unavailableReason: "exceeds_lifetime",
                  });
        const { client, deps, payments } = await setup({ price: none });
        const r = await callTool(client, "bugnet_start", start(deps, { minutes: 60 }));
        expect(r.text).toBe("package small-10m is busy now, try again soon.");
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

    it("asks for the whole task's estimate and names the window's price", async () => {
        const { client } = await setup();
        const props = await startProps(client);
        expect(props.minutes).toEqual(expect.objectContaining({ type: "integer", maximum: 1440 }));
        expect(props.minutes?.description).toBe(
            "Paid minutes for this start, your estimate of the whole task, rounded up to the " +
                "package's minutes. One payment buys them all, and confirmPriceUsd is then the " +
                "window's price. Stopping early refunds nothing, so pass your best estimate, not " +
                "a padded one",
        );
        expect(props.confirmPriceUsd?.description).toBe(
            "The package price you told the user as quoted, or the window's price with " +
                "minutes, shown in the approval prompt",
        );
    });
});
