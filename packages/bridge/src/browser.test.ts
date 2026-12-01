import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { aquaSession, browserOpener, payPageOpener, type RunSync, type Spawn } from "./browser.ts";
import { recordingLog } from "./testing/harness.ts";

const desktop = () => true;
const noDesktop = () => false;

function fakeSpawn() {
    const calls: { command: string; args: readonly string[]; options: unknown }[] = [];
    const child = Object.assign(new EventEmitter(), { unref: () => {} });
    const run: Spawn = (command, args, options) => {
        calls.push({ command, args, options });
        return child;
    };
    return { calls, child, run };
}

describe("pay_open_browser", () => {
    const opener = (
        setting: "auto" | boolean,
        platform: NodeJS.Platform,
        env: NodeJS.ProcessEnv,
        guiSession = desktop,
    ) => payPageOpener(setting, platform, env, recordingLog().log, { guiSession });

    it("is on in auto only on a Mac desktop session, outside SSH and CI", () => {
        expect(opener("auto", "darwin", {})).toBeTypeOf("function");
        expect(opener("auto", "darwin", {}, noDesktop)).toBeUndefined();
        expect(opener("auto", "linux", {})).toBeUndefined();
        expect(opener("auto", "win32", {})).toBeUndefined();
        for (const env of [
            { SSH_CONNECTION: "10.0.0.2 51234 10.0.0.1 22" },
            { SSH_TTY: "/dev/ttys003" },
            { CI: "true" },
            { CI: "" },
        ]) {
            expect(opener("auto", "darwin", env), JSON.stringify(env)).toBeUndefined();
        }
    });

    it("never asks for a desktop session off a Mac or when it is set", () => {
        let asked = 0;
        const counting = () => (asked++, true);
        opener("auto", "linux", {}, counting);
        opener(true, "darwin", {}, counting);
        opener(false, "darwin", {}, counting);
        expect(asked).toBe(0);
    });

    it("follows true and false as set", () => {
        expect(opener(true, "linux", { CI: "1", SSH_TTY: "/dev/pts/0" }, noDesktop)).toBeTypeOf(
            "function",
        );
        expect(opener(true, "win32", {})).toBeUndefined();
        expect(opener(false, "darwin", {})).toBeUndefined();
    });

    it("opens with the platform's own command", () => {
        const { calls, run } = fakeSpawn();
        payPageOpener("auto", "darwin", {}, recordingLog().log, { guiSession: desktop, run })!(
            "https://pay.bugnet.sh/o/ord_x",
        );
        expect(calls.map((c) => c.command)).toEqual(["open"]);
    });
});

describe("a desktop login session", () => {
    const answer =
        (out: Partial<ReturnType<RunSync>> | Error): RunSync =>
        (command, args, options) => {
            expect([command, args, options]).toEqual([
                "/bin/launchctl",
                ["managername"],
                {
                    encoding: "utf8",
                    timeout: 2_000,
                    shell: false,
                    stdio: ["ignore", "pipe", "ignore"],
                },
            ]);
            if (out instanceof Error) throw out;
            return { status: 0, stdout: "", ...out };
        };

    it("is one whose launchd manager is Aqua", () => {
        expect(aquaSession(answer({ stdout: "Aqua\n" }))).toBe(true);
    });

    it("fails closed on any other answer", () => {
        // Only Aqua turns auto on, so no other session name may ever count as a desktop
        for (const stdout of [
            "Background\n",
            "StandardIO\n",
            "LoginWindow\n",
            "System\n",
            "",
            "\n",
            "aqua\n",
            "Aqua Background\n",
        ]) {
            expect(aquaSession(answer({ stdout })), JSON.stringify(stdout)).toBe(false);
        }
        expect(aquaSession(answer({ stdout: "Aqua\n", status: 1 }))).toBe(false);
        expect(
            aquaSession(answer({ stdout: "", status: null, error: new Error("ETIMEDOUT") })),
        ).toBe(false);
        expect(aquaSession(answer(new Error("spawnSync /bin/launchctl ENOENT")))).toBe(false);
    });
});

describe("opening the pay page", () => {
    const url = "https://pay.bugnet.sh/o/ord_abcdefghijklmnopqrstuvwxyz";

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
