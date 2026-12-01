// Opens the pay page in the default browser, so a link no agent relays still reaches the user
import { spawn, spawnSync } from "node:child_process";
import type { Log } from "./log.ts";

export type BrowserSetting = "auto" | boolean;

export type RunSync = (
    command: string,
    args: readonly string[],
    options: {
        encoding: "utf8";
        timeout: number;
        shell: false;
        stdio: ["ignore", "pipe", "ignore"];
    },
) => { status: number | null; stdout: string; error?: Error };

// launchd names the login session's manager, Aqua at a Mac desktop and Background over SSH
export function aquaSession(run: RunSync = spawnSync): boolean {
    try {
        const r = run("/bin/launchctl", ["managername"], {
            encoding: "utf8",
            timeout: 2_000,
            shell: false,
            stdio: ["ignore", "pipe", "ignore"],
        });
        return r.error === undefined && r.status === 0 && r.stdout.trim() === "Aqua";
    } catch {
        return false;
    }
}

// Auto means a Mac desktop session, never over SSH or in CI, which a client may hide from the env
function autoOn(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, gui: () => boolean): boolean {
    if (platform !== "darwin") return false;
    if (env.SSH_CONNECTION !== undefined || env.SSH_TTY !== undefined) return false;
    return env.CI === undefined && gui();
}

export interface Child {
    on(event: "error", listener: (e: Error) => void): unknown;
    unref(): void;
}

export type Spawn = (
    command: string,
    args: readonly string[],
    options: { stdio: "ignore"; detached: true; shell: false },
) => Child;

const openers: Partial<Record<NodeJS.Platform, string>> = {
    darwin: "open",
    linux: "xdg-open",
    freebsd: "xdg-open",
};

// The link is one argument and no shell runs, so nothing in it is read as a command or a flag
export function browserOpener(
    platform: NodeJS.Platform,
    log: Log,
    run: Spawn = spawn,
): ((url: string) => void) | undefined {
    const command = openers[platform];
    if (command === undefined) return undefined;
    return (url) => {
        try {
            const child = run(command, [url], { stdio: "ignore", detached: true, shell: false });
            child.on("error", (e) => log.warn("pay page not opened", { err: e.message }));
            child.unref();
        } catch (e) {
            log.warn("pay page not opened", { err: e instanceof Error ? e.message : String(e) });
        }
    };
}

// The opener pay_open_browser asks for on this machine, or undefined when it is off
export function payPageOpener(
    setting: BrowserSetting,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    log: Log,
    opts: { guiSession?: () => boolean; run?: Spawn } = {},
): ((url: string) => void) | undefined {
    if (setting === false) return undefined;
    if (setting === "auto" && !autoOn(platform, env, opts.guiSession ?? (() => aquaSession()))) {
        return undefined;
    }
    return browserOpener(platform, log, opts.run);
}
