import { Client, type ClientCapabilities } from "@modelcontextprotocol/client";
import { InMemoryTransport, Server, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { legacyForClaudeCode, refusesProbe } from "./era.ts";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
    for (const close of open.splice(0)) await close();
});

const urlPrompts: ClientCapabilities = { elicitation: { form: {}, url: {} } };

// A client that probes server/discover first and falls back to initialize, as Claude Code does
async function connect(name: string, capabilities: ClientCapabilities): Promise<Client> {
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(
        () => {
            const server = new Server({ name: "s", version: "0" }, { capabilities: { tools: {} } });
            server.setRequestHandler("tools/list", async () => ({ tools: [] }));
            return server;
        },
        { transport: legacyForClaudeCode(serverSide) },
    );
    const client = new Client(
        { name, version: "2.1.327" },
        { capabilities, versionNegotiation: { mode: "auto" } },
    );
    await client.connect(clientSide);
    open.push(async () => {
        await client.close();
        await handle.close();
    });
    return client;
}

// The probe Claude Code 2.1.327 sent a stdio server on 2026-12-01, its clientInfo trimmed
function probe(name: string, capabilities: unknown = urlPrompts): JSONRPCMessage {
    return {
        jsonrpc: "2.0",
        id: "server-discover-probe-1",
        method: "server/discover",
        params: {
            _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name, version: "2.1.327" },
                "io.modelcontextprotocol/clientCapabilities": capabilities,
            },
        },
    };
}

describe("the 2025 protocol for Claude Code", () => {
    it("refuses only Claude Code's probe that declares URL prompts", () => {
        expect(refusesProbe(probe("claude-code"))).toBe(true);
        expect(refusesProbe(probe("cursor"))).toBe(false);
        expect(refusesProbe(probe("claude-code", { elicitation: { form: {} } }))).toBe(false);
        expect(refusesProbe(probe("claude-code", null))).toBe(false);
        const initialize: JSONRPCMessage = {
            jsonrpc: "2.0",
            id: 0,
            method: "initialize",
            params: {
                protocolVersion: "2025-11-25",
                capabilities: urlPrompts,
                clientInfo: { name: "claude-code", version: "2.1.327" },
            },
        };
        expect(refusesProbe(initialize)).toBe(false);
        expect(refusesProbe({ jsonrpc: "2.0", method: "server/discover" })).toBe(false);
    });

    it("answers the probe as a 2025 server does, so Claude Code sends initialize", async () => {
        const [inner, peer] = InMemoryTransport.createLinkedPair();
        const outer = legacyForClaudeCode(inner);
        const passed: JSONRPCMessage[] = [];
        outer.onmessage = (m) => passed.push(m);
        await outer.start();
        const answers: JSONRPCMessage[] = [];
        peer.onmessage = (m) => answers.push(m);
        await peer.start();
        await peer.send(probe("claude-code"));
        await peer.send(probe("cursor"));
        // Both transports deliver in promise jobs, which have all run by the next turn
        await new Promise((r) => setImmediate(r));
        expect(answers).toEqual([
            {
                jsonrpc: "2.0",
                id: "server-discover-probe-1",
                error: { code: -32601, message: "Method not found" },
            },
        ]);
        expect(passed).toEqual([probe("cursor")]);
        await outer.close();
    });

    it("lands Claude Code on 2025-11-25 with URL prompts", async () => {
        const client = await connect("claude-code", urlPrompts);
        expect(client.getProtocolEra()).toBe("legacy");
        expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
        expect((await client.listTools()).tools).toEqual([]);
    });

    it("leaves every other client on the protocol it negotiates", async () => {
        const other = await connect("cursor", urlPrompts);
        expect(other.getProtocolEra()).toBe("modern");
        const noPrompts = await connect("claude-code", { elicitation: { form: {} } });
        expect(noPrompts.getProtocolEra()).toBe("modern");
    });
});
