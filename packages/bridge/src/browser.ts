// Opens the pay page in the default browser, so a link no agent relays still reaches the user
import { spawn } from "node:child_process";
import type { Log } from "./log.ts";

export type BrowserSetting = "auto" | boolean;

// Auto means a Mac desktop, so never over SSH, where the browser is on another machine, or in CI
export function browserOn(
    setting: BrowserSetting,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
): boolean {
    if (setting !== "auto") return setting;
    return (
        platform === "darwin" &&
        env.SSH_CONNECTION === undefined &&
        env.SSH_TTY === undefined &&
        env.CI === undefined
    );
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
