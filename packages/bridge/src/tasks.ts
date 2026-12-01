// Autopay's spend and paid minutes per sandbox, a folder per task and a file per order, no lock
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { dailyCeilingUsd, taskHoursCeiling } from "./config.ts";
import {
    create,
    isMissing,
    LedgerError,
    nameOf,
    orderIdPattern,
    privateFolder,
    syncFolder,
} from "./spend.ts";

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
const taskName = /^[0-9a-f]{64}$/;
const maxFileBytes = 4096;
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

function checkOrder(orderId: string): void {
    if (typeof orderId !== "string" || !orderIdPattern.test(orderId)) {
        throw new LedgerError("ledger_order");
    }
}

function checkTask(task: string): void {
    if (!taskName.test(task)) throw new LedgerError("ledger_task");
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

    private async read(folder: string, name: string): Promise<Entry | null | "unreadable"> {
        let text: string;
        try {
            const fh = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                const st = await fh.stat();
                if (!st.isFile() || st.size > maxFileBytes) return "unreadable";
                text = await fh.readFile("utf8");
            } finally {
                await fh.close();
            }
        } catch (e) {
            return isMissing(e) ? null : "unreadable";
        }
        return parse(text, name) ?? "unreadable";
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
        // A temp file is skipped, since it is counted only once linked under its order's name
        for (const name of names) {
            if (!taskName.test(name)) continue;
            const e = await this.read(folder, name);
            const t = e === "unreadable" ? unreadable : (e ?? { micros: 0, minutes: 0 });
            sum.micros += t.micros;
            sum.minutes += t.minutes;
        }
        return sum;
    }

    // Tasks are dropped by folder age, at most once an hour per process
    private async sweep(): Promise<void> {
        if (this.now() - this.swept < sweepEveryMs) return;
        this.swept = this.now();
        const cutoff = this.now() - taskRetentionMs;
        for (const name of await readdir(this.dir).catch(() => [] as string[])) {
            if (!taskName.test(name)) continue;
            const folder = join(this.dir, name);
            const st = await lstat(folder).catch(() => null);
            if (st === null || !st.isDirectory() || st.mtimeMs >= cutoff) continue;
            for (const file of await readdir(folder).catch(() => [] as string[])) {
                const fst = await lstat(join(folder, file)).catch(() => null);
                if (fst !== null && !fst.isDirectory()) {
                    await unlink(join(folder, file)).catch(() => {});
                }
            }
            await rmdir(folder).catch(() => {});
        }
    }

    async totals(task: string): Promise<TaskTotals> {
        checkTask(task);
        return this.sum(join(this.dir, task));
    }

    // The file is made before the task is summed, so the later of two claims always sees the other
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
        const file = join(folder, nameOf(orderId));
        const tmp = `${file}.${randomUUID()}.tmp`;
        try {
            await create(tmp, this.body(orderId, add, "reserved"));
            await link(tmp, file);
        } catch (e) {
            await unlink(tmp).catch(() => {});
            if ((e as NodeJS.ErrnoException).code === "EEXIST") return { kind: "already_reserved" };
            throw new LedgerError("ledger_io");
        }
        await unlink(tmp).catch(() => {});
        let used: TaskTotals;
        try {
            await syncFolder(folder);
            used = await this.sum(folder);
        } catch (e) {
            await unlink(file).catch(() => {});
            throw e instanceof LedgerError ? e : new LedgerError("ledger_io");
        }
        const cap: TaskCap | null =
            used.micros > caps.micros
                ? "task_usd"
                : used.minutes > caps.minutes
                  ? "task_hours"
                  : null;
        if (cap !== null) {
            await unlink(file).catch(() => {});
            const spent = { micros: used.micros - add.micros, minutes: used.minutes - add.minutes };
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
        const folder = join(this.dir, held.task);
        const file = join(folder, nameOf(orderId));
        this.mine.delete(orderId);
        if (!spent) {
            try {
                await unlink(file);
            } catch (e) {
                if (!isMissing(e)) throw new LedgerError("ledger_io");
            }
            return;
        }
        const tmp = `${file}.${randomUUID()}.tmp`;
        try {
            await create(tmp, this.body(orderId, held, "spent"));
            await rename(tmp, file);
            await syncFolder(folder);
        } catch {
            await unlink(tmp).catch(() => {});
            throw new LedgerError("ledger_io");
        }
    }

    // Moves a start order from its order's task to its sandbox's, once the start named a handle
    async tie(orderId: string, handle: string): Promise<void> {
        checkOrder(orderId);
        const name = nameOf(orderId);
        const from = join(this.dir, orderTask(orderId));
        const source = join(from, name);
        if ((await lstat(source).catch(() => null))?.isFile() !== true) return;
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
