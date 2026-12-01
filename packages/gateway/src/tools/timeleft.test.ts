import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";
import { JobState, OutputStream, PlacementState } from "../gen/bugnet/router/v1/router_pb.ts";
import {
    callTool,
    connectTools,
    fakeRouter,
    packageOption,
    placement,
    routerError,
    testDeps,
    testHandle,
    testNow,
    type RouterImpl,
} from "../testing/harness.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

const more = packageOption("small-10m-more", 3_355n);

// A sandbox whose deadline is ms from the test clock, with every tool's own call answered
function router(ms: number, over: RouterImpl = {}): RouterImpl & { looks: string[] } {
    const looks: string[] = [];
    return {
        looks,
        getPlacement: () => {
            looks.push("placement");
            return {
                placement: placement(PlacementState.READY, {
                    deadline: timestampFromMs(testNow + ms),
                }),
            };
        },
        listExtensions: () => {
            looks.push("extensions");
            return { options: [packageOption("small-10m", 9_000n), more] };
        },
        exec: () => ({
            jobId: "j1",
            state: JobState.EXITED,
            exitCode: 0,
            stdoutTail: bytes("done\n"),
            stderrTail: bytes(""),
            cursor: "c1",
        }),
        async *watchJob() {
            yield {
                cursor: "c2",
                frame: {
                    case: "output",
                    value: { stream: OutputStream.STDOUT, data: bytes("tick\n") },
                },
            };
        },
        listFiles: () => ({ entries: [{ path: "a.txt", size: 1n }] }),
        readFile: () => ({ data: bytes("x"), eof: true }),
        writeFile: (req) => ({ size: BigInt(req.data.length) }),
        ...over,
    };
}

async function call(impl: RouterImpl, tool: string, args: Record<string, unknown>) {
    const client = await connectTools(testDeps({ router: fakeRouter(impl) }));
    return callTool<{ message: string }>(client, tool, { handle: testHandle, ...args });
}

const tools: [string, Record<string, unknown>][] = [
    ["bugnet_exec", { cmd: "true", waitSeconds: 0 }],
    ["bugnet_job", { jobId: "j1", waitSeconds: 0 }],
    ["bugnet_list_files", {}],
    ["bugnet_read_file", { path: "a.txt" }],
    ["bugnet_write_file", { path: "a.txt", content: "x" }],
];

const nudge = "2 min left. Extend with small-10m-more for $0.003355 before then.";

describe("the time-left line", () => {
    it.each(tools)(
        "%s names the time left and the extension once under 3 minutes",
        async (tool, a) => {
            const r = await call(router(150_000), tool, a);
            expect(r.isError).toBe(false);
            expect(r.text.split("\n")).toContain(nudge);
            expect(r.structured.message.split("\n")).toContain(nudge);
        },
    );

    it.each(tools)("%s adds nothing with more time left", async (tool, a) => {
        const impl = router(10 * 60_000);
        const r = await call(impl, tool, a);
        expect(r.isError).toBe(false);
        expect(r.text).not.toMatch(/ left\. /);
        expect(impl.looks).toEqual(["placement"]);
    });

    it("says under 1 min in the last minute", async () => {
        const r = await call(router(40_000), "bugnet_exec", { cmd: "true", waitSeconds: 0 });
        expect(r.structured.message).toContain(
            "Under 1 min left. Extend with small-10m-more for $0.003355 before then.",
        );
    });

    it("names another extension when the package's own is not offered", async () => {
        const impl = router(150_000, {
            listExtensions: () => ({ options: [packageOption("small-30m", 9_000n)] }),
        });
        const r = await call(impl, "bugnet_exec", { cmd: "true", waitSeconds: 0 });
        expect(r.structured.message).toContain(
            "2 min left. Extend with small-30m for $0.009 before then.",
        );
    });

    it("says to download first when no extension is available", async () => {
        const impl = router(150_000, {
            listExtensions: () => ({
                options: [
                    packageOption("small-10m-more", 3_355n, {
                        available: false,
                        unavailableReason: "exceeds_lifetime",
                    }),
                ],
            }),
        });
        const r = await call(impl, "bugnet_exec", { cmd: "true", waitSeconds: 0 });
        expect(r.structured.message).toContain(
            "2 min left, and this sandbox cannot be extended. Download what you need before then.",
        );
    });

    it("still names the time left when the extensions cannot be listed", async () => {
        const impl = router(150_000, {
            listExtensions: () => {
                throw routerError(Code.Unavailable);
            },
        });
        const r = await call(impl, "bugnet_exec", { cmd: "true", waitSeconds: 0 });
        expect(r.isError).toBe(false);
        expect(r.structured.message).toContain(
            "2 min left. bugnet_status lists the extensions and their prices.",
        );
    });

    it.each(tools)("%s keeps its answer when the placement cannot be read", async (tool, a) => {
        const impl = router(150_000, {
            getPlacement: () => {
                throw routerError(Code.Unavailable);
            },
        });
        const r = await call(impl, tool, a);
        expect(r.isError).toBe(false);
        expect(r.text).not.toMatch(/ left/);
    });

    it("adds nothing for a sandbox that is not running or has no deadline", async () => {
        for (const p of [
            placement(PlacementState.PLACING, { deadline: timestampFromMs(testNow + 60_000) }),
            placement(PlacementState.READY, { deadline: undefined }),
            placement(PlacementState.READY, { deadline: timestampFromMs(testNow - 1_000) }),
        ]) {
            const r = await call(
                router(0, { getPlacement: () => ({ placement: p }) }),
                "bugnet_exec",
                {
                    cmd: "true",
                    waitSeconds: 0,
                },
            );
            expect(r.isError).toBe(false);
            expect(r.text).not.toMatch(/ left/);
        }
    });

    it("skips the look when the command used up the call's time", async () => {
        const clock = { now: testNow };
        const impl = router(150_000, {
            exec: () => {
                clock.now += 40_000;
                return {
                    jobId: "j1",
                    state: JobState.EXITED,
                    exitCode: 0,
                    stdoutTail: bytes("done\n"),
                    stderrTail: bytes(""),
                    cursor: "c1",
                };
            },
        });
        const client = await connectTools(
            testDeps({ router: fakeRouter(impl), now: () => clock.now }),
        );
        const r = await callTool(client, "bugnet_exec", {
            handle: testHandle,
            cmd: "true",
            waitSeconds: 0,
        });
        expect(r.isError).toBe(false);
        expect(impl.looks).toEqual([]);
    });
});
