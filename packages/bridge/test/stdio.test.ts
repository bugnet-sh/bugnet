import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PlacementState } from "@bugnet/gateway/gen";
import { packageOption, placement } from "@bugnet/gateway/testing";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    fakeGateway,
    fakeSecretsRoute,
    grantRouter,
    testHandle,
    type FakeGateway,
    type FakeSecretsRoute,
} from "../src/testing/harness.ts";
import { buildBridge } from "../src/build.ts";

// BUGNET_BRIDGE_BIN and BUGNET_BRIDGE_NODE point the test at one more bundle and another Node
const node = process.env.BUGNET_BRIDGE_NODE ?? process.execPath;
const sources = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const value = "hf_FromTheShell_9f8e7d6c5b4a";
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
};

let dir = "";
let gateway: FakeGateway;
let route: FakeSecretsRoute;
const bins: Record<string, string> = { sources };

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "bugnet-bridge-stdio-"));
    // The bundle as pnpm build and prepack make it, which is what npm ships
    bins.bundle = join(dir, "main.js");
    await buildBridge(bins.bundle);
    if (process.env.BUGNET_BRIDGE_BIN) bins.given = process.env.BUGNET_BRIDGE_BIN;
    gateway = await fakeGateway({
        ...grantRouter,
        estimate: () => ({ options: [packageOption("small-10m", 50_000n)] }),
        createPlacement: () => ({ handle: testHandle, placement: placement(PlacementState.READY) }),
        getPlacement: () => ({ placement: placement(PlacementState.READY) }),
    });
    route = await fakeSecretsRoute();
    // A test run never opens a browser on the machine running it
    await writeFile(
        join(dir, "mcp.toml"),
        `secrets_url = "${route.url}"\npay_open_browser = false\n`,
    );
}, 60_000);

afterAll(async () => {
    await gateway.close();
    await route.close();
    await rm(dir, { recursive: true, force: true });
});

describe.each(["sources", "bundle", ...(process.env.BUGNET_BRIDGE_BIN ? ["given"] : [])])(
    "the bugnet-mcp command from its %s",
    (which) => {
        const bin = () => bins[which] as string;
        it("prints its version and usage, and refuses an unknown flag", { timeout: 60_000 }, () => {
            const version = spawnSync(node, [bin(), "--version"], { encoding: "utf8" });
            expect(version.stdout).toBe(`${pkg.version}\n`);
            expect(version.status).toBe(0);
            const help = spawnSync(node, [bin(), "--help"], { encoding: "utf8" });
            expect(help.stdout).toMatch(/^Usage: bugnet-mcp \[--gateway URL\] \[--config FILE\]/);
            const bad = spawnSync(node, [bin(), "--gatewy", "x"], { encoding: "utf8" });
            expect(bad.status).toBe(2);
            expect(bad.stdout).toBe("");
            expect(bad.stderr).toMatch(/^bugnet-mcp: /);
        });

        it("serves Claude Code on the 2025 protocol, where its URL prompts close", async () => {
            const transport = new StdioClientTransport({
                command: node,
                args: [bin(), "--gateway", gateway.url, "--config", join(dir, "mcp.toml")],
                cwd: dir,
                stderr: "pipe",
            });
            const client = new Client(
                { name: "claude-code", version: "2.1.327" },
                {
                    capabilities: { elicitation: { form: {}, url: {} } },
                    versionNegotiation: { mode: "auto" },
                },
            );
            await client.connect(transport);
            try {
                expect(client.getProtocolEra()).toBe("legacy");
                expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
                const { tools } = await client.listTools();
                expect(tools.map((t) => t.name)).toContain("bugnet_start");
            } finally {
                await client.close();
            }
        });

        for (const era of ["legacy", "modern"] as const) {
            // A release pins only the deploy's box keys, so the fake route's development key fails
            it(
                `serves the gateway over stdio to a ${era} client and refuses an unpinned key`,
                { timeout: 60_000 },
                async () => {
                    const transport = new StdioClientTransport({
                        command: node,
                        args: [bin(), "--gateway", gateway.url, "--config", join(dir, "mcp.toml")],
                        env: { ...getDefaultEnvironment(), HF_TOKEN: value },
                        cwd: dir,
                        stderr: "pipe",
                    });
                    let stderr = "";
                    transport.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
                    const client = new Client(
                        { name: "stdio-test", version: "0" },
                        era === "modern" ? { versionNegotiation: { mode: "auto" } } : {},
                    );
                    await client.connect(transport);
                    route.requests.length = 0;
                    try {
                        expect(client.getProtocolEra()).toBe(era);
                        expect(client.getInstructions()).toMatch(/^Bugnet runs code/);
                        const { tools } = await client.listTools();
                        expect(tools.map((t) => t.name)).toContain("bugnet_quote");
                        expect(tools.map((t) => t.name)).not.toContain("bugnet_secret_put_grant");
                        const q = await client.callTool({
                            name: "bugnet_quote",
                            arguments: { workload: "script" },
                        });
                        const quoteId = (q.structuredContent as { quoteId: string }).quoteId;
                        // Without a prompt the bridge adds secrets only to sandboxes it started
                        await client.callTool({
                            name: "bugnet_start",
                            arguments: { quoteId, packageId: "small-10m", confirmPriceUsd: "0.05" },
                        });
                        const r = await client.callTool({
                            name: "bugnet_secret_from_env",
                            arguments: {
                                handle: testHandle,
                                name: "HF_TOKEN",
                                source: { type: "env", variable: "HF_TOKEN" },
                                hosts: ["huggingface.co"],
                            },
                        });
                        expect(r.isError).toBe(true);
                        expect(r.content).toEqual([
                            {
                                type: "text",
                                text:
                                    "secret: no listed sealing key is one this build pins " +
                                    "(listed dev-only-1). A newer Bugnet bridge may be needed.",
                            },
                        ]);
                        expect(route.requests.map((q) => `${q.method} ${q.path}`)).toEqual([
                            "GET /v1/sealing-key",
                        ]);
                        expect(route.opened).toEqual([]);
                    } finally {
                        await client.close();
                    }
                    expect(stderr).toMatch(/"msg":"secret refused"/);
                    expect(stderr).not.toContain(value);
                    expect(stderr).not.toContain(testHandle);
                },
            );
        }
    },
);
