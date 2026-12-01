// Autopay's spend and paid minutes per sandbox, a folder per task and a file per order, no lock
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { dailyCeilingUsd, taskHoursCeiling } from "./config.ts";
import {
    checkOrder,
    claimFile,
    create,
    entryName,
    isMissing,
    LedgerError,
    nameOf,
    privateFolder,
    readEntry,
    settleFile,
    staleTempMs,
    sweep,
    syncFolder,
} from "./spend.ts";

export const handlePattern = /^sbx_[a-z2-7]{26}$/;

export function isHandle(v: unknown): v is string {
    return typeof v === "string" && handlePattern.test(v);
}

export interface TaskTotals {
    micros: number;
    minutes: number;
}

export type TaskCap = "task_usd" | "task_hours";

export type TaskClaim =
    | { kind: "reserved" }
    | { kind: "already_reserved" }
    | { kind: "over"; cap: TaskCap; spent: TaskTotals };

export interface TaskLedgerOptions {
    // ~/.config/bugnet/tasks, beside the spend ledger
    dir: string;
    now?: () => number;
}

interface Entry {
    orderId: string;
    micros: number;
    minutes: number;
    state: "reserved" | "spent";
    at: number;
}

// Longer than any task may keep a sandbox, so a live task is never dropped
export const taskRetentionMs = 48 * 3_600_000;
const sweepEveryMs = 3_600_000;
// A sandbox whose start never joined its task, so autopay pays nothing more for it
const untiedName = "untied";
// A file that cannot be read is a whole task, so nothing more is paid for it
const unreadable: TaskTotals = {
    micros: dailyCeilingUsd * 1_000_000,
    minutes: taskHoursCeiling * 60,
};

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export function handleTask(handle: string): string {
    return digest(`handle\0${handle}`);
}

// A start has no handle until it is redeemed, so its task is named by its order until then
export function orderTask(orderId: string): string {
    return digest(`order\0${orderId}`);
}

function checkTask(task: string): void {
    if (!entryName.test(task)) throw new LedgerError("ledger_task");
}

function checkAmount(t: TaskTotals): void {
    for (const n of [t.micros, t.minutes]) {
        if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("task amount");
    }
}

function parse(text: string, name: string): Entry | null {
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch {
        return null;
    }
    const e = v as Entry;
    if (
        typeof e !== "object" ||
        e === null ||
        typeof e.orderId !== "string" ||
        nameOf(e.orderId) !== name ||
        !Number.isSafeInteger(e.micros) ||
        e.micros < 0 ||
        !Number.isSafeInteger(e.minutes) ||
        e.minutes < 0 ||
        (e.state !== "reserved" && e.state !== "spent")
    ) {
        return null;
    }
    return e;
}

export class TaskLedger {
    private readonly dir: string;
    private readonly now: () => number;
    // This process's own reservations and the task each sits in now
    private readonly mine = new Map<string, { task: string } & TaskTotals>();
    private swept = -Infinity;

    constructor(opts: TaskLedgerOptions) {
        this.dir = opts.dir;
        this.now = opts.now ?? Date.now;
    }

    private async folder(task: string): Promise<string> {
        checkTask(task);
        await privateFolder(this.dir);
        const folder = join(this.dir, task);
        await privateFolder(folder);
        return folder;
    }

    private body(orderId: string, t: TaskTotals, state: Entry["state"]): string {
        return JSON.stringify({ orderId, ...t, state, at: this.now() });
    }

    private async sum(folder: string): Promise<TaskTotals> {
        let names: string[];
        try {
            names = await readdir(folder);
        } catch (e) {
            if (isMissing(e)) return { micros: 0, minutes: 0 };
            throw new LedgerError("ledger_io");
        }
        const sum = { micros: 0, minutes: 0 };
        for (const name of names) {
            if (!entryName.test(name) && name !== untiedName) continue;
            const e = name === untiedName ? "unreadable" : await readEntry(folder, name, parse);
            const t = e === "unreadable" ? unreadable : (e ?? { micros: 0, minutes: 0 });
            sum.micros += t.micros;
            sum.minutes += t.minutes;
        }
        return sum;
    }

    // Tasks go by folder age and stale temp files by their own, at most once an hour per process
    private async sweep(): Promise<void> {
        if (this.now() - this.swept < sweepEveryMs) return;
        this.swept = this.now();
        const cutoff = this.now() - taskRetentionMs;
        const stale = (name: string, st: Stats) =>
            st.isFile() && name.endsWith(".tmp") && st.mtimeMs < this.now() - staleTempMs;
        for (const name of await readdir(this.dir).catch(() => [] as string[])) {
            if (!entryName.test(name)) continue;
            const folder = join(this.dir, name);
            const st = await lstat(folder).catch(() => null);
            if (st === null || !st.isDirectory()) continue;
            if (st.mtimeMs >= cutoff) {
                await sweep(folder, stale).catch(() => {});
                continue;
            }
            await sweep(folder, () => true).catch(() => {});
            await rmdir(folder).catch(() => {});
        }
    }

    async totals(task: string): Promise<TaskTotals> {
        checkTask(task);
        return this.sum(join(this.dir, task));
    }

    // Holds the order's dollars and minutes before anything is signed
    async claim(
        task: string,
        orderId: string,
        add: TaskTotals,
        caps: TaskTotals,
    ): Promise<TaskClaim> {
        checkOrder(orderId);
        checkAmount(add);
        const folder = await this.folder(task);
        await this.sweep().catch(() => {});
        const c = await claimFile(
            folder,
            orderId,
            this.body(orderId, add, "reserved"),
            () => this.sum(folder),
            (used) => used.micros > caps.micros || used.minutes > caps.minutes,
        );
        if (c.kind === "already_reserved") return c;
        if (c.kind === "over") {
            const cap: TaskCap = c.used.micros > caps.micros ? "task_usd" : "task_hours";
            const spent = {
                micros: c.used.micros - add.micros,
                minutes: c.used.minutes - add.minutes,
            };
            return { kind: "over", cap, spent };
        }
        this.mine.set(orderId, { task, ...add });
        return { kind: "reserved" };
    }

    // Spent stays counted, and a payment that surely moved nothing frees its order
    async settle(orderId: string, spent: boolean): Promise<void> {
        checkOrder(orderId);
        const held = this.mine.get(orderId);
        if (held === undefined) return;
        this.mine.delete(orderId);
        const body = spent ? this.body(orderId, held, "spent") : null;
        await settleFile(join(this.dir, held.task), orderId, body);
    }

    // An unreadable entry counts as present, so a payment is never recorded twice
    // Unreadable is its own answer, since a read that failed once says nothing of the entry
    async has(task: string, orderId: string): Promise<boolean | "unreadable"> {
        checkTask(task);
        checkOrder(orderId);
        const e = await readEntry(join(this.dir, task), nameOf(orderId), parse);
        return e === "unreadable" ? e : e !== null;
    }

    // A payment autopay did not make, such as one by hand at the link, still counts in full
    async record(task: string, orderId: string, add: TaskTotals): Promise<boolean> {
        checkOrder(orderId);
        checkAmount(add);
        const folder = await this.folder(task);
        const c = await claimFile(
            folder,
            orderId,
            this.body(orderId, add, "spent"),
            () => this.sum(folder),
            () => false,
        );
        return c.kind === "reserved";
    }

    // Kept beside the task's orders, so the mark outlives the process that could not tie
    async markUntied(handle: string): Promise<void> {
        const folder = await this.folder(handleTask(handle));
        try {
            await create(join(folder, untiedName), untiedName);
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new LedgerError("ledger_io");
        }
        await syncFolder(folder).catch(() => {});
    }

    // Any doubt reads as marked
    async untied(handle: string): Promise<boolean> {
        const path = join(this.dir, handleTask(handle), untiedName);
        try {
            await lstat(path);
            return true;
        } catch (e) {
            return !isMissing(e);
        }
    }

    // Moves a start order from its order's task to its sandbox's, once the start named a handle
    async tie(orderId: string, handle: string): Promise<void> {
        checkOrder(orderId);
        const name = nameOf(orderId);
        const from = join(this.dir, orderTask(orderId));
        const source = join(from, name);
        // Only a missing order means nothing to tie, any other failure must fail the tie
        let st: Stats;
        try {
            st = await lstat(source);
        } catch (e) {
            if (isMissing(e)) return;
            throw new LedgerError("ledger_io");
        }
        if (!st.isFile()) throw new LedgerError("ledger_io");
        const task = handleTask(handle);
        const to = await this.folder(task);
        try {
            await link(source, join(to, name));
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new LedgerError("ledger_io");
        }
        await syncFolder(to).catch(() => {});
        await unlink(source).catch(() => {});
        await rmdir(from).catch(() => {});
        const held = this.mine.get(orderId);
        if (held !== undefined) held.task = task;
    }
}
