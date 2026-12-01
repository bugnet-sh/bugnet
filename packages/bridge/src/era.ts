// Claude Code closes a URL prompt by itself only on a 2025 connection, so its 2026 probe is refused
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    METHOD_NOT_FOUND,
    type JSONRPCMessage,
    type Transport,
} from "@modelcontextprotocol/server";

// Claude Code's own name in the clientInfo of its server/discover probe
const claudeCode = "claude-code";

function record(v: unknown): Record<string, unknown> | undefined {
    return typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : undefined;
}

// A 2025 server answers server/discover with method not found, and Claude Code then sends initialize
export function refusesProbe(message: JSONRPCMessage): boolean {
    const m = message as { id?: unknown; method?: unknown; params?: unknown };
    if (m.method !== "server/discover" || m.id === undefined) return false;
    const meta = record(record(m.params)?._meta);
    if (record(meta?.[CLIENT_INFO_META_KEY])?.name !== claudeCode) return false;
    const elicitation = record(record(meta?.[CLIENT_CAPABILITIES_META_KEY])?.elicitation);
    return elicitation !== undefined && "url" in elicitation;
}

// The stdio transport as serveStdio uses it, answering Claude Code's probe before serveStdio sees it
export function legacyForClaudeCode(inner: Transport): Transport {
    const outer: Transport = {
        start: () => inner.start(),
        send: (message, options) => inner.send(message, options),
        close: () => inner.close(),
        setProtocolVersion: (version) => inner.setProtocolVersion?.(version),
    };
    inner.onmessage = (message, extra) => {
        if (!refusesProbe(message)) {
            outer.onmessage?.(message, extra);
            return;
        }
        const id = (message as { id: string | number }).id;
        inner
            .send({
                jsonrpc: "2.0",
                id,
                error: { code: METHOD_NOT_FOUND, message: "Method not found" },
            })
            .catch((e: unknown) => outer.onerror?.(e instanceof Error ? e : new Error(String(e))));
    };
    inner.onclose = () => outer.onclose?.();
    inner.onerror = (e) => outer.onerror?.(e);
    return outer;
}
