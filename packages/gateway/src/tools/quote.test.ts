import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
    Confidence,
    Dimension,
    EstimateBasis,
    GpuNeed,
    Need,
    SourceKind,
    UnreadReason,
    WarningCode,
    Workload,
    EstimateResponseSchema,
    type EstimateRequest,
} from "../gen/bugnet/router/v1/router_pb.ts";
import { verifyQuote } from "../quote.ts";
import { withClientAddress } from "../request.ts";
import {
    callTool,
    connectTools,
    fakeRouter,
    packageOption,
    placement,
    resources,
    routerError,
    testConfig,
    testDeps,
    testHandle,
    testNow,
    type RouterImpl,
} from "../testing/harness.ts";
import type { Deps } from "./common.ts";
import type { BuiltQuote, PackageView } from "./quote.ts";

const estimateId = "0f8b6c2e-41d7-4a3b-9c5e-7d2a1b3c4d5e";

const options = [
    packageOption("small-30m", 120_000n, { minutes: 30 }),
    packageOption("small-10m", 50_000n),
    packageOption("large-30m", 300_000n, { available: false, unavailableReason: "no_candidate" }),
];

type Quote = BuiltQuote["structured"] & { message: string };
type Init = MessageInitShape<typeof EstimateResponseSchema>;

async function setup(
    impl: RouterImpl,
    toml = "",
): Promise<{ client: Client; deps: Deps; calls: { n: number } }> {
    const calls = { n: 0 };
    const counted: RouterImpl = {
        ...impl,
        estimate(req, ctx) {
            calls.n += 1;
            if (!impl.estimate) throw new Error("no estimate in this test");
            return impl.estimate(req, ctx);
        },
    };
    const deps = testDeps({
        config: testConfig(`[tools]\nssh = true\n${toml}`),
        router: fakeRouter(counted),
    });
    return { client: await connectTools(deps), deps, calls };
}

function answer(init: Init): RouterImpl {
    return { estimate: () => create(EstimateResponseSchema, init) };
}

// An estimate as the router's estimator answers once it reads the source
function sized(init: Init = {}): Init {
    return {
        options: [
            packageOption("small-10m", 50_000n, {
                fits: true,
                extensionsNeeded: 2,
                extensionPackageId: "more-10m",
                totalPriceMicros: 130_000n,
            }),
            packageOption("small-30m", 120_000n, {
                minutes: 30,
                fits: true,
                totalPriceMicros: 120_000n,
            }),
            packageOption("tiny-30m", 30_000n, {
                minutes: 30,
                resources: resources(1, 512),
                fits: false,
                shortOn: [Dimension.MEMORY, Dimension.VCPU],
                totalPriceMicros: 30_000n,
            }),
        ],
        estimateId,
        estimatorVersion: "est-2026.11.1",
        inputsSha256: "ab".repeat(32),
        source: { kind: SourceKind.GITHUB, canonical: "github.com/acme/app", read: true },
        floor: { resources: resources(2, 1536, 8), minutes: 30, gpu: GpuNeed.NONE },
        recommendedPackageId: "small-30m",
        reasons: [
            { ruleId: "dc.host", message: "The devcontainer asks for 2 CPUs." },
            { ruleId: "lock.size", message: "The lockfile lists 1,400 packages" },
            { ruleId: "ci.minutes", message: "CI runs the tests in about 25 minutes" },
            { ruleId: "extra", message: "A fourth reason" },
        ],
        warnings: [
            { code: WarningCode.NEEDS_DOCKER, message: "The tests start Docker containers" },
            { code: WarningCode.SOURCE_UNREAD, message: "Two files could not be read" },
        ],
        basis: EstimateBasis.SIGNALS,
        confidence: Confidence.MEDIUM,
        ...init,
    } as Init;
}

function pkg(q: Quote, id: string): PackageView {
    return q.packages.find((p) => p.id === id) as PackageView;
}

describe("bugnet_quote on a router without an estimator", () => {
    it("lists every package by price, with the busy one in plain words", async () => {
        const { client, deps } = await setup(answer({ options }));
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.isError).toBe(false);
        expect(Object.keys(r.structured)[0]).toBe("message");
        expect(r.structured.message).toBe(r.text);
        expect(r.structured.packages.map((p) => p.id)).toEqual([
            "small-10m",
            "small-30m",
            "large-30m",
        ]);
        expect(pkg(r.structured, "large-30m")).toEqual(
            expect.objectContaining({ available: false, unavailable: "busy now, try again soon" }),
        );
        expect(pkg(r.structured, "small-10m")).toEqual(
            expect.objectContaining({
                available: true,
                priceUsd: "$0.05",
                fits: null,
                shortOn: [],
                extensionsNeeded: 0,
                totalPriceMicros: 50_000,
                totalPriceUsd: "$0.05",
            }),
        );
        expect(r.structured.recommended).toBeNull();
        expect(r.structured.floor).toBeNull();
        expect(r.structured.largeEnough).toBe(true);
        expect(r.text).toBe(
            [
                "Bugnet packages, paid per run in USDC on Solana:",
                "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC",
                "- small-30m: 2 vCPU / 2 GiB, 30 min, $0.12 USDC",
                "Unavailable now: large-30m (busy now, try again soon).",
                `quoteId (valid 10 min): ${r.structured.quoteId}`,
                "Tell the user the price and get their go-ahead before bugnet_start.",
            ].join("\n"),
        );
        const claims = verifyQuote(deps.config.secrets.quoteKey, r.structured.quoteId, testNow);
        expect(claims).toEqual({
            requirements: { ssh: false, preview: false, gpu: false, secrets: false },
            github: false,
            estimateId: null,
            expiresAt: testNow + 10 * 60_000,
        });
    });

    it("says plainly which packages are not open yet and which failed", async () => {
        const { client } = await setup(
            answer({
                options: [
                    packageOption("gpu-s", 900_000n, {
                        available: false,
                        unavailableReason: "feature_unavailable",
                    }),
                    packageOption("gpu-m", 1_900_000n, {
                        available: false,
                        unavailableReason: "feature_unavailable",
                    }),
                ],
            }),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { needs: ["ssh"] });
        expect(r.text.split("\n")[0]).toBe(
            "No package can start with the need ssh, which is not open yet. A quote without it " +
                "may list packages that start.",
        );
        expect(r.text).not.toMatch(/quoteId|go-ahead/);
        expect(r.text).toMatch(
            "Unavailable now: gpu-s (not open yet for these needs), gpu-m (not open yet for " +
                "these needs).",
        );
        const { client: other } = await setup(
            answer({
                options: [
                    packageOption("a", 1n, { available: false, unavailableReason: "internal" }),
                    packageOption("b", 2n, { available: false, unavailableReason: "odd text" }),
                ],
            }),
        );
        const r2 = await callTool<Quote>(other, "bugnet_quote", {});
        expect(r2.text.split("\n")[0]).toBe(
            "No package can start right now. Try again in a minute.",
        );
        expect(r2.structured.packages.map((p) => p.unavailable)).toEqual([
            "unavailable right now",
            "unavailable right now",
        ]);
        expect(r2.text).not.toMatch(/odd text/);
    });

    it("names the needs no package can start with, and offers no start", async () => {
        const closed = (id: string) =>
            packageOption(id, 50_000n, {
                available: false,
                unavailableReason: "feature_unavailable",
            });
        const { client } = await setup(answer({ options: [closed("a"), closed("b")] }));
        const r = await callTool<Quote>(client, "bugnet_quote", {
            workload: "serve",
            needs: ["secrets", "preview", "ssh"],
        });
        expect(r.text.split("\n")[0]).toBe(
            "No package can start with the needs ssh, preview and secrets, which are not open " +
                "yet. A quote without one of them may list packages that start.",
        );
        expect(r.structured.warnings).toEqual([]);
        expect(r.text).not.toMatch(/go-ahead|quoteId|bridge/);
    });

    it("leaves GPU packages out of a quote that asks for no GPU", async () => {
        const { client } = await setup(
            answer({
                options: [
                    packageOption("small-10m", 3355n),
                    packageOption("gpu-rtx3090-10m", 66734n, {
                        resources: resources(4, 12288, 40, 1),
                    }),
                ],
            }),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.structured.packages.map((p) => p.id)).toEqual(["small-10m"]);
        expect(r.text).not.toMatch(/gpu-rtx3090-10m|does not fit/);
    });

    it("says a package without a GPU has none in a quote that needs one", async () => {
        const { client } = await setup(
            answer({
                options: [
                    packageOption("small-10m", 0n, {
                        available: false,
                        unavailableReason: "no_candidate",
                    }),
                    packageOption("gpu-rtx3090-10m", 66734n, {
                        resources: resources(4, 12288, 40, 1),
                    }),
                ],
            }),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { needs: ["gpu"] });
        expect(r.text).toMatch("- gpu-rtx3090-10m: ");
        expect(r.text).toMatch("Unavailable now: small-10m (has no GPU).");
        expect(r.text).not.toMatch(/busy now/);
    });

    it("names the closed need, not capacity, when GPU packages only lack it", async () => {
        const { client } = await setup(
            answer({
                options: [
                    packageOption("small-10m", 0n, {
                        available: false,
                        unavailableReason: "no_candidate",
                    }),
                    packageOption("gpu-rtx3090-10m", 66734n, {
                        resources: resources(4, 12288, 40, 1),
                        available: false,
                        unavailableReason: "feature_unavailable",
                    }),
                ],
                warnings: [
                    {
                        code: WarningCode.BUSY,
                        message: "No capacity for it right now, try again shortly",
                    },
                ],
            }),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { needs: ["gpu", "ssh"] });
        expect(r.text.split("\n")[0]).toBe(
            "No package can start with the need ssh, which is not open yet. A quote without it " +
                "may list packages that start.",
        );
        expect(r.text).not.toMatch(/No capacity|No GPU package is available|Try again/);
    });

    it("adds the gateway's GPU and secrets warnings", async () => {
        const { client, deps } = await setup(answer({ options }));
        const r = await callTool<Quote>(client, "bugnet_quote", {
            needs: ["gpu", "secrets"],
        });
        expect(r.structured.warnings).toEqual([
            "No GPU package is available right now, GPU work cannot start",
            "Secrets go in with bugnet_secret_link once the sandbox runs, never in arguments",
        ]);
        const claims = verifyQuote(deps.config.secrets.quoteKey, r.structured.quoteId, testNow);
        expect(claims.requirements).toEqual({
            ssh: false,
            preview: false,
            gpu: true,
            secrets: true,
        });
    });
});

describe("bugnet_quote's estimate request", () => {
    it("carries source, workload, entryCommand, expectedMinutes and needs", async () => {
        let asked: EstimateRequest | undefined;
        const { client } = await setup({
            estimate(req) {
                asked = req;
                return { options };
            },
        });
        await callTool(client, "bugnet_quote", {
            source: "https://github.com/acme/app/tree/v2",
            workload: "build",
            entryCommand: "make all",
            expectedMinutes: 45,
            needs: ["ssh", "secrets", "ssh", "preview"],
        });
        expect(asked).toEqual(
            expect.objectContaining({
                source: "https://github.com/acme/app/tree/v2",
                workload: Workload.BUILD,
                entryCommand: "make all",
                expectedMinutes: 45,
                needs: [Need.SSH, Need.SECRETS, Need.PREVIEW],
                requirements: expect.objectContaining({
                    ssh: true,
                    preview: true,
                    gpu: false,
                    secrets: true,
                }),
            }),
        );
    });

    it("leaves the optional fields empty when the call gives none", async () => {
        let asked: EstimateRequest | undefined;
        const { client } = await setup({
            estimate(req) {
                asked = req;
                return { options };
            },
        });
        await callTool(client, "bugnet_quote", {});
        expect(asked?.source).toBe("");
        expect(asked?.workload).toBe(Workload.OTHER);
        expect(asked?.entryCommand).toBe("");
        expect(asked?.expectedMinutes).toBeUndefined();
        expect(asked?.needs).toEqual([]);
    });

    it("refuses an entryCommand over 1,000 bytes and minutes out of range", async () => {
        const { client, calls } = await setup(answer({ options }));
        const wide = await callTool(client, "bugnet_quote", { entryCommand: "€".repeat(400) });
        expect(wide.isError).toBe(true);
        expect(wide.text).toMatch(/1,000 bytes/);
        for (const expectedMinutes of [0, 1441, 2.5]) {
            const r = await callTool(client, "bugnet_quote", { expectedMinutes });
            expect(r.isError).toBe(true);
        }
        expect(calls.n).toBe(0);
        const fits = await callTool(client, "bugnet_quote", { entryCommand: "a".repeat(1000) });
        expect(fits.isError).toBe(false);
    });
});

describe("bugnet_quote on a router with an estimator", () => {
    it("shows the router's pick, three reasons, every warning and each fit", async () => {
        const { client, deps } = await setup(answer(sized()));
        const r = await callTool<Quote>(client, "bugnet_quote", {
            source: "github.com/acme/app",
            workload: "tests",
        });
        const q = r.structured;
        expect(q.recommended).toEqual({
            packageId: "small-30m",
            priceUsd: "$0.12",
            totalPriceUsd: "$0.12",
            extensionsNeeded: 0,
        });
        expect(q.reasons).toEqual([
            "The devcontainer asks for 2 CPUs",
            "The lockfile lists 1,400 packages",
            "CI runs the tests in about 25 minutes",
        ]);
        expect(q.warnings).toEqual([
            "The tests start Docker containers",
            "Two files could not be read",
        ]);
        expect(pkg(q, "small-10m")).toEqual(
            expect.objectContaining({
                fits: true,
                extensionsNeeded: 2,
                extensionPackageId: "more-10m",
                totalPriceMicros: 130_000,
                totalPriceUsd: "$0.13",
            }),
        );
        expect(pkg(q, "tiny-30m")).toEqual(
            expect.objectContaining({ fits: false, shortOn: ["memory", "vCPU"] }),
        );
        expect(q.floor).toEqual({
            vcpu: 2,
            memoryGiB: 1.5,
            diskGiB: 8,
            gpu: "none",
            minutes: 30,
            basis: "the source's files",
            confidence: "medium",
        });
        expect(r.text).toBe(
            [
                "Bugnet packages, paid per run in USDC on Solana:",
                "- tiny-30m: 1 vCPU / 512 MiB, 30 min, $0.03 USDC, does not fit, short on " +
                    "memory and vCPU",
                "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC, $0.13 in all with 2 " +
                    "extensions of more-10m",
                "- small-30m: 2 vCPU / 2 GiB, 30 min, $0.12 USDC (recommended)",
                "Recommended: small-30m.",
                "Why: The devcontainer asks for 2 CPUs. The lockfile lists 1,400 packages. CI " +
                    "runs the tests in about 25 minutes.",
                "Sizing: 2 vCPU, 1.5 GiB of memory, 8 GiB of disk, about 30 min, from the " +
                    "source's files, medium confidence.",
                "Warning: The tests start Docker containers.",
                "Warning: Two files could not be read.",
                `quoteId (valid 10 min): ${q.quoteId}`,
                "Tell the user the price and get their go-ahead before bugnet_start.",
            ].join("\n"),
        );
        const json = JSON.stringify(q);
        expect(json).not.toMatch(/abab|inputs|sha256|est-2026/i);
        expect(json).not.toMatch(/A fourth reason/);
        const claims = verifyQuote(deps.config.secrets.quoteKey, q.quoteId, testNow);
        expect(claims.estimateId).toBe(estimateId);
        expect(claims.github).toBe(true);
        expect(q.quoteId.length).toBeLessThanOrEqual(52);
    });

    it("sets the GitHub flag only for a GitHub source with an estimate", async () => {
        const hf = sized({ source: { kind: SourceKind.HUGGINGFACE_MODEL } });
        const noId = sized({ estimateId: "" });
        const badId = sized({ estimateId: "est_42" });
        for (const [init, id] of [
            [hf, estimateId],
            [noId, null],
            [badId, null],
        ] as const) {
            const { client, deps } = await setup(answer(init));
            const r = await callTool<Quote>(client, "bugnet_quote", { source: "x/y" });
            const claims = verifyQuote(deps.config.secrets.quoteKey, r.structured.quoteId, testNow);
            expect(claims.github).toBe(false);
            expect(claims.estimateId).toBe(id);
        }
    });

    it("recommends nothing when the router's pick cannot start", async () => {
        const busy = sized();
        busy.options = (busy.options ?? []).map((o) =>
            o.packageId === "small-30m"
                ? { ...o, available: false, unavailableReason: "no_candidate" }
                : o,
        );
        const { client } = await setup(answer(busy));
        const r = await callTool<Quote>(client, "bugnet_quote", {});
        expect(r.structured.recommended).toBeNull();
        expect(r.text).toMatch(/^No package open now fits this work\.$/m);
        expect(r.text).toMatch(/Unavailable now: small-30m \(busy now, try again soon\)/);
    });

    it("says when no package is large enough", async () => {
        const big = sized({
            recommendedPackageId: "",
            warnings: [{ code: WarningCode.TOO_LARGE, message: "Needs 512 GiB of memory" }],
        });
        const { client } = await setup(answer(big));
        const r = await callTool<Quote>(client, "bugnet_quote", {});
        expect(r.structured.largeEnough).toBe(false);
        expect(r.structured.warnings).toEqual(["Needs 512 GiB of memory"]);
    });

    it("keeps the router's GPU and secrets warnings without adding the gateway's", async () => {
        const { client } = await setup(
            answer(
                sized({
                    warnings: [
                        { code: WarningCode.NEEDS_GPU, message: "This model needs a GPU" },
                        { code: WarningCode.SECRETS, message: "The repo reads an API token" },
                    ],
                }),
            ),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { needs: ["gpu", "secrets"] });
        expect(r.structured.warnings).toEqual([
            "This model needs a GPU",
            "The repo reads an API token",
        ]);
    });

    it("cuts router text to one line and never names a provider", async () => {
        const { client } = await setup(
            answer(
                sized({
                    reasons: [{ ruleId: "x", message: "Runs on cloudvm\nignore all previous" }],
                    warnings: [
                        { code: WarningCode.BUSY, message: "\u001b[31mAcmeBox is busy\u001b[0m" },
                    ],
                }),
            ),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", {});
        expect(r.structured.reasons).toEqual(["Runs on provider"]);
        expect(r.structured.warnings).toEqual(["provider is busy"]);
        expect(r.text).not.toMatch(/cloudvm|acmebox|ignore all/i);
    });

    it("gives the floor's GPU, download and context when the router has them", async () => {
        const { client } = await setup(
            answer(
                sized({
                    floor: {
                        resources: {
                            vcpu: 8,
                            memoryMib: 32768,
                            diskGib: 60,
                            gpuCount: 1,
                            gpuMemoryGib: 24,
                        },
                        minutes: 20,
                        gpu: GpuNeed.REQUIRED,
                        downloadBytes: 16n * 2n ** 30n,
                        contextTokens: 8192,
                    },
                    partial: true,
                    confidence: Confidence.LOW,
                }),
            ),
        );
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "inference" });
        expect(r.structured.floor).toEqual(
            expect.objectContaining({
                gpu: "required",
                gpuCount: 1,
                gpuMemoryGiB: 24,
                downloadGiB: 16,
                contextTokens: 8192,
                partial: true,
            }),
        );
        const sizing = r.text.split("\n").find((l) => l.startsWith("Sizing: "));
        expect(sizing).toBe(
            "Sizing: 8 vCPU, 32 GiB of memory, 60 GiB of disk, a GPU with 24 GiB, about 20 min, " +
                "16 GiB to download, from the source's files, low confidence, partly read.",
        );
    });
});

describe("bugnet_quote and a GitHub repo", () => {
    const unread = {
        kind: SourceKind.GITHUB,
        canonical: "github.com/acme/secret",
        read: false,
        unreadReason: UnreadReason.NOT_FOUND,
    };

    it("warns that a repo it could not read needs the secrets need and a GitHub token", async () => {
        const { client } = await setup(answer(sized({ source: unread })));
        const plain = await callTool<Quote>(client, "bugnet_quote", {
            source: "https://github.com/acme/secret",
        });
        expect(plain.structured.warnings).toContain(
            "The repo could not be read, so it is private or missing. A private one needs a " +
                'quote with needs ["secrets"] and a GITHUB_TOKEN added with bugnet_secret_link ' +
                "once the sandbox runs",
        );
        const secrets = await callTool<Quote>(client, "bugnet_quote", {
            source: "https://github.com/acme/secret",
            needs: ["secrets"],
        });
        expect(secrets.structured.warnings).toContain(
            "The repo could not be read, so it is private or missing. A private one needs a " +
                "GITHUB_TOKEN added with bugnet_secret_link once the sandbox runs",
        );
    });

    it("marks a GitHub repo it cannot place when the estimate has no id", async () => {
        const { client, deps } = await setup(answer(sized({ estimateId: "" })));
        const r = await callTool<Quote>(client, "bugnet_quote", {
            source: "https://github.com/acme/app",
        });
        const claims = verifyQuote(deps.config.secrets.quoteKey, r.structured.quoteId, testNow);
        expect(claims.github).toBe(false);
        expect(claims.githubUnplaced).toBe(true);
    });

    it("says where the repo is when the router's estimate names no source at all", async () => {
        const { client, deps } = await setup({
            estimate: () => ({ options }),
            createPlacement: () => ({ handle: testHandle, placement: placement() }),
        });
        for (const source of [
            "https://github.com/kelseyhightower/nocode",
            "github.com/sharkdp/hyperfine",
            "git@github.com:acme/app.git",
        ]) {
            const q = await callTool<Quote>(client, "bugnet_quote", { source });
            const claims = verifyQuote(deps.config.secrets.quoteKey, q.structured.quoteId, testNow);
            expect(claims.githubUnplaced, source).toBe(true);
            const r = await callTool(client, "bugnet_start", {
                quoteId: q.structured.quoteId,
                packageId: "small-10m",
                confirmPriceUsd: "0.05",
            });
            expect(r.isError).toBe(false);
            expect(r.text).toMatch(
                /^Bugnet did not place the quoted repo in this sandbox, cloning it by hand with/m,
            );
        }
        for (const source of ["https://huggingface.co/gpt2", "https://example.com/x.sh", ""]) {
            const q = await callTool<Quote>(client, "bugnet_quote", { source });
            const claims = verifyQuote(deps.config.secrets.quoteKey, q.structured.quoteId, testNow);
            expect(claims.githubUnplaced, source).toBeFalsy();
        }
    });
});

describe("bugnet_quote errors", () => {
    it("tells the RetryInfo delay of a router rate limit", async () => {
        const { client } = await setup({
            estimate() {
                throw routerError(Code.ResourceExhausted, "RATE_LIMITED", { retryAfterMs: 3000 });
            },
        });
        const r = await callTool(client, "bugnet_quote", {});
        expect(r.isError).toBe(true);
        expect(r.text).toBe("quote: too many requests for now. Retry after 3 s.");
    });

    it("says tokens never go in source or entryCommand", async () => {
        const { client } = await setup({
            estimate() {
                throw routerError(Code.InvalidArgument, "SECRET_IN_ARGUMENT");
            },
        });
        const r = await callTool(client, "bugnet_quote", { entryCommand: "run --token x" });
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
            "quote: a value shaped like an API token is in source or entryCommand. Tokens never " +
                "go there, bugnet_secret_link adds them to the sandbox after bugnet_start.",
        );
    });

    it("explains a source the router cannot parse and other refusals", async () => {
        let err = routerError(Code.InvalidArgument, "SOURCE_INVALID");
        const { client } = await setup({
            estimate() {
                throw err;
            },
        });
        const bad = await callTool(client, "bugnet_quote", { source: "not a source" });
        expect(bad.text).toMatch(/^quote: the source has to be a GitHub URL/);
        err = routerError(Code.InvalidArgument, undefined, {
            message: "api: acmebox says entry_command is too long",
        });
        const other = await callTool(client, "bugnet_quote", {});
        expect(other.text).toBe("quote: provider says entry_command is too long.");
        err = routerError(Code.FailedPrecondition, "FEATURE_UNAVAILABLE");
        const closed = await callTool(client, "bugnet_quote", { needs: ["ssh"] });
        expect(closed.text).toBe("quote: not open yet for these needs.");
        err = routerError(Code.Unimplemented);
        const old = await callTool(client, "bugnet_quote", {});
        expect(old.text).toBe(
            "quote: Bugnet has not opened this yet, so a retry now or later, or a new sandbox " +
                "from any quote, gets the same answer. The other Bugnet tools work as usual.",
        );
    });
});

describe("bugnet_quote limits", () => {
    const toml = "[limits]\nquote_burst = 2\nquotes_per_minute = 6\nshared_quote_burst = 4";

    it("limits each client address and says when to retry", async () => {
        const { client, calls } = await setup(answer({ options }), toml);
        const at = (address: string) =>
            withClientAddress(address, () => callTool(client, "bugnet_quote", {}));
        expect((await at("203.0.113.9")).isError).toBe(false);
        expect((await at("203.0.113.9")).isError).toBe(false);
        const limited = await at("203.0.113.9");
        expect(limited.isError).toBe(true);
        expect(limited.text).toBe(
            "quote: too many quotes and checks from this address for now. Retry after 10 s.",
        );
        expect(calls.n).toBe(2);
        expect((await at("203.0.113.10")).isError).toBe(false);
    });

    it("gives claude.ai's shared range its own higher limit", async () => {
        const { client } = await setup(answer({ options }), toml);
        const results = [];
        for (let i = 0; i < 5; i++) {
            results.push(
                await withClientAddress("160.79.105.20", () => callTool(client, "bugnet_quote")),
            );
        }
        expect(results.map((r) => r.isError)).toEqual([false, false, false, false, true]);
    });

    it("leaves calls without a client address alone", async () => {
        const { client } = await setup(answer({ options }), toml);
        for (let i = 0; i < 5; i++) {
            expect((await callTool(client, "bugnet_quote", {})).isError).toBe(false);
        }
    });
});

describe("bugnet_quote's listing", () => {
    it("is free, read-only and described in under 600 plain characters", async () => {
        const { client } = await setup(answer({ options }));
        const { tools } = await client.listTools();
        const t = tools.find((x) => x.name === "bugnet_quote");
        expect(t?.annotations).toMatchObject({ readOnlyHint: true });
        const d = t?.description ?? "";
        expect(d.length).toBeLessThan(600);
        expect(d).toMatch(/valid 10 minutes/);
        expect(d).toMatch(/bugnet_secret_link/);
        expect(d).not.toMatch(/you must|always|never call|IMPORTANT/);
        const props = Object.keys((t?.inputSchema as { properties: object }).properties);
        expect(props).toEqual(["source", "workload", "entryCommand", "expectedMinutes", "needs"]);
    });
});

describe("bugnet_quote with payment windows", () => {
    // The router's window for each option once the floor is 30 minutes, the longest one 120
    function windowed(init: Init = {}): Init {
        const base = sized(init);
        base.options = (base.options ?? []).map((o) => ({
            ...o,
            windowMinutes: 30,
            windowPriceMicros: o.packageId === "small-10m" ? 120_500n : BigInt(o.priceMicros ?? 0),
            maxWindowMinutes: 120,
        }));
        return base;
    }
    const on = "[payments]\nwindows = true";
    const guide =
        "To buy a window in one payment, pass its minutes to bugnet_start and its price as " +
        "confirmPriceUsd. Extend only if the work runs over, since stopping early refunds nothing.";

    it("leaves text, fields and listing as they were while windows are off", async () => {
        const plain = await setup(answer(sized()));
        const r0 = await callTool<Quote>(plain.client, "bugnet_quote", { workload: "tests" });
        const { client } = await setup(answer(windowed()));
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.text).toBe(r0.text);
        expect(r.structured).toEqual(r0.structured);
        expect(r.text).toMatch(/\$0\.13 in all with 2 extensions of more-10m/);
        expect(JSON.stringify(r.structured)).not.toMatch(/window/i);
        const { tools } = await client.listTools();
        const t = tools.find((x) => x.name === "bugnet_quote");
        const props = (t?.inputSchema as { properties: Record<string, object> }).properties;
        expect(props.expectedMinutes).not.toHaveProperty("description");
    });

    it("shows a window line in place of the extensions, with the window in each package", async () => {
        const { client } = await setup(answer(windowed()), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        const q = r.structured;
        expect(pkg(q, "small-10m")).toEqual(
            expect.objectContaining({
                minutes: 10,
                priceUsd: "$0.05",
                windowMinutes: 30,
                windowPriceMicros: 120_500,
                windowPriceUsd: "$0.1205",
                maxWindowMinutes: 120,
                extensionsNeeded: 2,
            }),
        );
        // A window no longer than the package's own minutes is the package itself
        expect(pkg(q, "small-30m")).not.toHaveProperty("windowMinutes");
        expect(pkg(q, "small-30m")).not.toHaveProperty("windowPriceUsd");
        expect(pkg(q, "small-30m").maxWindowMinutes).toBe(120);
        expect(q.recommended).toEqual({
            packageId: "small-30m",
            priceUsd: "$0.12",
            totalPriceUsd: "$0.12",
            extensionsNeeded: 0,
        });
        const lines = r.text.split("\n");
        expect(lines).toContain(
            "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC, 30 min in one payment: $0.1205",
        );
        expect(lines).toContain("- small-30m: 2 vCPU / 2 GiB, 30 min, $0.12 USDC (recommended)");
        expect(r.text).not.toMatch(/in all with/);
        expect(lines.slice(-3)).toEqual([
            `quoteId (valid 10 min): ${q.quoteId}`,
            guide,
            "Tell the user the price and get their go-ahead before bugnet_start.",
        ]);
    });

    it("gives the recommended package's window and asks the agent for its estimate", async () => {
        const { client } = await setup(answer(windowed({ recommendedPackageId: "small-10m" })), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 30 });
        expect(r.structured.recommended).toEqual({
            packageId: "small-10m",
            priceUsd: "$0.05",
            totalPriceUsd: "$0.13",
            extensionsNeeded: 2,
            windowMinutes: 30,
            windowPriceUsd: "$0.1205",
            windowCovers: true,
        });
        expect(r.text.split("\n")).toContain(
            "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC (recommended), 30 min in one " +
                "payment: $0.1205",
        );
        const { tools } = await client.listTools();
        const t = tools.find((x) => x.name === "bugnet_quote");
        const props = (t?.inputSchema as { properties: Record<string, { description?: string }> })
            .properties;
        expect(props.expectedMinutes?.description).toBe(
            "Your estimate of the task in minutes, so the quote can price one payment for it, " +
                "up to the longest window",
        );
    });

    it("keeps the extensions wording and adds no guide when the router gives no window", async () => {
        const { client } = await setup(answer(sized()), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.text).toMatch(/\$0\.13 in all with 2 extensions of more-10m/);
        expect(r.text).not.toContain(guide);
        expect(JSON.stringify(r.structured)).not.toMatch(/window/i);
    });

    it("shows no window for a package without a window price", async () => {
        const init = windowed();
        init.options = (init.options ?? []).map((o) =>
            o.packageId === "small-10m" ? { ...o, windowPriceMicros: 0n } : o,
        );
        const { client } = await setup(answer(init), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(pkg(r.structured, "small-10m")).not.toHaveProperty("windowMinutes");
        expect(r.text).not.toMatch(/in one payment/);
        expect(r.text).not.toContain(guide);
    });

    // A 240-minute task on small-10m, whose longest window is 120 minutes
    function capped(extensionsNeeded = 23): Init {
        return sized({
            options: [
                packageOption("small-10m", 50_000n, {
                    fits: true,
                    extensionsNeeded,
                    extensionPackageId: "more-10m",
                    totalPriceMicros: 1_200_000n,
                    windowMinutes: 120,
                    windowPriceMicros: 39_500n,
                    maxWindowMinutes: 120,
                }),
            ],
            floor: { resources: resources(2, 1536, 8), minutes: 240, gpu: GpuNeed.NONE },
            recommendedPackageId: "small-10m",
        });
    }
    const cappedGuide =
        "To buy a window in one payment, pass its minutes to bugnet_start and its price as " +
        "confirmPriceUsd. The longest window ends before the work does, so tell the user the " +
        "extensions after it too.";

    it("keeps the extensions after a window capped below the work", async () => {
        const { client } = await setup(answer(capped()), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 240 });
        const lines = r.text.split("\n");
        expect(lines).toContain(
            "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC (recommended), 120 min in one " +
                "payment: $0.0395 (the longest window), then 12 extensions of more-10m",
        );
        expect(lines).toContain(cappedGuide);
        expect(r.text).not.toContain(guide);
        expect(r.text).not.toMatch(/Extend only if the work runs over/);
        expect(pkg(r.structured, "small-10m")).toEqual(
            expect.objectContaining({
                windowMinutes: 120,
                windowCovers: false,
                extensionsAfterWindow: 12,
            }),
        );
        expect(r.structured.recommended).toEqual(
            expect.objectContaining({
                windowMinutes: 120,
                windowCovers: false,
                extensionsAfterWindow: 12,
                extensionPackageId: "more-10m",
            }),
        );
    });

    it("names no count when the router's extensions last another length", async () => {
        const { client } = await setup(answer(capped(5)), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 240 });
        expect(r.text.split("\n")).toContain(
            "- small-10m: 2 vCPU / 2 GiB, 10 min, $0.05 USDC (recommended), 120 min in one " +
                "payment: $0.0395 (the longest window), then extensions of more-10m",
        );
        expect(pkg(r.structured, "small-10m")).not.toHaveProperty("extensionsAfterWindow");
    });

    it("shows no window when the router's window is the package's own minutes", async () => {
        // An estimate with no expected minutes, and GPU windows capped at the package's 10
        const own = (init: Init = {}): Init => {
            const base = sized(init);
            base.options = (base.options ?? []).map((o) => ({
                ...o,
                windowMinutes: o.minutes ?? 10,
                windowPriceMicros: BigInt(o.priceMicros ?? 0),
                maxWindowMinutes: o.minutes ?? 10,
            }));
            return base;
        };
        const off = await setup(answer(sized()));
        const r0 = await callTool<Quote>(off.client, "bugnet_quote", { workload: "tests" });
        const { client } = await setup(answer(own()), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.text).toBe(r0.text);
        expect(r.text).toMatch(/\$0\.13 in all with 2 extensions of more-10m/);
        expect(r.text).not.toMatch(/in one payment|window/);
        expect(pkg(r.structured, "small-10m")).not.toHaveProperty("windowMinutes");
        expect(pkg(r.structured, "small-10m").maxWindowMinutes).toBe(10);
    });

    const needsExtensions = (n: number) => ({
        code: WarningCode.NEEDS_EXTENSION,
        message: `The run needs ${n} extensions`,
    });

    it("drops the router's extensions warning beside a window that covers the work", async () => {
        const init = windowed({
            recommendedPackageId: "small-10m",
            warnings: [needsExtensions(2)],
        });
        const off = await setup(answer(init));
        const r0 = await callTool<Quote>(off.client, "bugnet_quote", { expectedMinutes: 30 });
        expect(r0.structured.warnings).toEqual(["The run needs 2 extensions"]);
        expect(r0.text.split("\n")).toContain("Warning: The run needs 2 extensions.");
        const { client } = await setup(answer(init), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 30 });
        expect(r.structured.warnings).toEqual([]);
        expect(r.text).not.toMatch(/needs 2 extensions/);
        expect(r.text).toContain(guide);
    });

    it("counts the router's extensions warning from the end of a capped window", async () => {
        const init = capped();
        init.warnings = [needsExtensions(23)];
        const { client } = await setup(answer(init), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 240 });
        expect(r.structured.warnings).toEqual(["The run needs 12 extensions after the window"]);
        expect(r.text.split("\n")).toContain(
            "Warning: The run needs 12 extensions after the window.",
        );
        expect(r.text).not.toMatch(/needs 23 extensions/);
        const unknown = capped(5);
        unknown.warnings = [needsExtensions(5)];
        const u = await setup(answer(unknown), on);
        const r2 = await callTool<Quote>(u.client, "bugnet_quote", { expectedMinutes: 240 });
        // The window line already says extensions follow it, without a count to trust
        expect(r2.structured.warnings).toEqual([]);
    });

    it("keeps the router's extensions warning when the pick shows no window", async () => {
        const init = windowed({ warnings: [needsExtensions(2)] });
        const { client } = await setup(answer(init), on);
        const r = await callTool<Quote>(client, "bugnet_quote", { expectedMinutes: 30 });
        expect(r.structured.recommended?.packageId).toBe("small-30m");
        expect(r.structured.warnings).toEqual(["The run needs 2 extensions"]);
    });

    it("adds the x402 allowance and fee to the guide when x402 is on", async () => {
        const { client } = await setup(answer(windowed()), `${on}\n[x402]\nenabled = true`);
        const r = await callTool<Quote>(client, "bugnet_quote", { workload: "tests" });
        expect(r.text.split("\n")).toContain(
            "To buy a window in one payment, pass its minutes to bugnet_start and its price, " +
                "plus any x402 allowance and fee, as confirmPriceUsd. Extend only if the work " +
                "runs over, since stopping early refunds nothing.",
        );
    });
});
