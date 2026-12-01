import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { browserOn, browserOpener, type Spawn } from "./browser.ts";
import { recordingLog } from "./testing/harness.ts";

describe("pay_open_browser", () => {
    it("is on in auto only on a Mac desktop, outside SSH and CI", () => {
        expect(browserOn("auto", "darwin", {})).toBe(true);
        expect(browserOn("auto", "linux", {})).toBe(false);
        expect(browserOn("auto", "win32", {})).toBe(false);
        expect(browserOn("auto", "darwin", { SSH_CONNECTION: "10.0.0.2 51234 10.0.0.1 22" })).toBe(
            false,
        );
        expect(browserOn("auto", "darwin", { SSH_TTY: "/dev/ttys003" })).toBe(false);
        expect(browserOn("auto", "darwin", { CI: "true" })).toBe(false);
        expect(browserOn("auto", "darwin", { CI: "" })).toBe(false);
    });

    it("follows true and false as set", () => {
        expect(browserOn(true, "linux", { CI: "1", SSH_TTY: "/dev/pts/0" })).toBe(true);
        expect(browserOn(false, "darwin", {})).toBe(false);
    });
});

describe("opening the pay page", () => {
    const url = "https://pay.bugnet.sh/o/ord_abcdefghijklmnopqrstuvwxyz";

    function fakeSpawn() {
        const calls: { command: string; args: readonly string[]; options: unknown }[] = [];
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        const run: Spawn = (command, args, options) => {
            calls.push({ command, args, options });
            return child;
        };
        return { calls, child, run };
    }

    it("runs open with the link as its one argument and no shell", () => {
        const { calls, run } = fakeSpawn();
        browserOpener("darwin", recordingLog().log, run)!(url);
        expect(calls).toEqual([
            {
                command: "open",
                args: [url],
                options: { stdio: "ignore", detached: true, shell: false },
            },
        ]);
    });

    it("uses xdg-open on Linux and has no opener elsewhere", () => {
        const { calls, run } = fakeSpawn();
        browserOpener("linux", recordingLog().log, run)!(url);
        expect(calls.map((c) => c.command)).toEqual(["xdg-open"]);
        expect(browserOpener("win32", recordingLog().log, run)).toBeUndefined();
    });

    it("logs a failed open without the link", () => {
        const { child, run } = fakeSpawn();
        const { log, lines } = recordingLog();
        browserOpener("darwin", log, run)!(url);
        child.emit("error", new Error("spawn open ENOENT"));
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toMatchObject({ msg: "pay page not opened" });
        expect(lines[0]).not.toContain("ord_");
    });
});
