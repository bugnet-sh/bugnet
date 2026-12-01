import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleTask, orderTask, TaskLedger, taskRetentionMs } from "./tasks.ts";

const handle = "sbx_" + "a".repeat(26);
const other = "sbx_" + "b".repeat(26);
const caps = { micros: 5_000_000, minutes: 240 };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

let dir = "";
let tasks = "";

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bugnet-tasks-"));
    tasks = join(dir, "tasks");
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe("the task ledger", () => {
    it("names a task by a hash of its handle, never the handle itself", async () => {
        expect(handleTask(handle)).toMatch(/^[0-9a-f]{64}$/);
        expect(handleTask(handle)).not.toBe(handleTask(other));
        expect(orderTask("ord_a")).not.toBe(handleTask("ord_a"));
        const ledger = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        expect(await ledger.claim(task, "ord_a", { micros: 1, minutes: 10 }, caps)).toEqual({
            kind: "reserved",
        });
        expect(await readdir(tasks)).toEqual([task]);
        const [file] = await readdir(join(tasks, task));
        expect(file).toBe(hash("ord_a"));
        expect(await readFile(join(tasks, task, file!), "utf8")).not.toContain(handle);
    });

    it("holds a task's dollars and minutes under its caps", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        expect(await ledger.totals(task)).toEqual({ micros: 0, minutes: 0 });
        expect(
            await ledger.claim(task, "ord_a", { micros: 4_000_000, minutes: 200 }, caps),
        ).toEqual({ kind: "reserved" });
        expect(await ledger.claim(task, "ord_b", { micros: 1_000_001, minutes: 0 }, caps)).toEqual({
            kind: "over",
            cap: "task_usd",
            spent: { micros: 4_000_000, minutes: 200 },
        });
        expect(await ledger.claim(task, "ord_c", { micros: 1, minutes: 41 }, caps)).toEqual({
            kind: "over",
            cap: "task_hours",
            spent: { micros: 4_000_000, minutes: 200 },
        });
        // An order over a cap leaves nothing behind, and the exact remainder still fits
        expect(await ledger.claim(task, "ord_d", { micros: 1_000_000, minutes: 40 }, caps)).toEqual(
            { kind: "reserved" },
        );
        expect(await ledger.totals(task)).toEqual({ micros: 5_000_000, minutes: 240 });
        // Another sandbox's task is its own
        expect(
            await ledger.claim(handleTask(other), "ord_e", { micros: 5_000_000, minutes: 1 }, caps),
        ).toEqual({ kind: "reserved" });
    });

    it("refuses an order already reserved, and keeps a spent one while freeing a moved-nothing one", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        await ledger.claim(task, "ord_a", { micros: 1_000_000, minutes: 10 }, caps);
        expect(await ledger.claim(task, "ord_a", { micros: 1, minutes: 0 }, caps)).toEqual({
            kind: "already_reserved",
        });
        await ledger.claim(task, "ord_b", { micros: 2_000_000, minutes: 10 }, caps);
        await ledger.settle("ord_a", true);
        await ledger.settle("ord_b", false);
        expect(await ledger.totals(task)).toEqual({ micros: 1_000_000, minutes: 10 });
        // An order this process never reserved is left alone
        await ledger.settle("ord_z", false);
        expect(await ledger.totals(task)).toEqual({ micros: 1_000_000, minutes: 10 });
    });

    it("survives a restart, so a new process sees what the task spent", async () => {
        const task = handleTask(handle);
        const first = new TaskLedger({ dir: tasks });
        await first.claim(task, "ord_a", { micros: 3_000_000, minutes: 120 }, caps);
        await first.settle("ord_a", true);
        // A reservation whose process died before it settled still counts
        await first.claim(task, "ord_b", { micros: 1_000_000, minutes: 10 }, caps);
        const second = new TaskLedger({ dir: tasks });
        expect(await second.totals(task)).toEqual({ micros: 4_000_000, minutes: 130 });
        expect(await second.claim(task, "ord_c", { micros: 1_000_001, minutes: 0 }, caps)).toEqual(
            expect.objectContaining({ kind: "over", cap: "task_usd" }),
        );
    });

    it("ties a start order's task to its sandbox once the start has a handle", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        const start = orderTask("ord_start");
        await ledger.claim(start, "ord_start", { micros: 50_000, minutes: 60 }, caps);
        await ledger.settle("ord_start", true);
        await ledger.tie("ord_start", handle);
        const task = handleTask(handle);
        expect(await ledger.totals(task)).toEqual({ micros: 50_000, minutes: 60 });
        expect(await ledger.totals(start)).toEqual({ micros: 0, minutes: 0 });
        expect(await readdir(tasks)).toEqual([task]);
        // Tying again, from another process, or an order the ledger never saw, changes nothing
        await ledger.tie("ord_start", handle);
        await new TaskLedger({ dir: tasks }).tie("ord_start", handle);
        await ledger.tie("ord_unknown", handle);
        expect(await ledger.totals(task)).toEqual({ micros: 50_000, minutes: 60 });
        await ledger.claim(task, "ord_ext", { micros: 3_355, minutes: 10 }, caps);
        expect(await ledger.totals(task)).toEqual({ micros: 53_355, minutes: 70 });
    });

    it("fails a tie it cannot read, and ties nothing only when there is no start order", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        await ledger.claim(orderTask("ord_s"), "ord_s", { micros: 50_000, minutes: 10 }, caps);
        const folder = join(tasks, orderTask("ord_s"));
        await chmod(folder, 0o000);
        try {
            await expect(ledger.tie("ord_s", handle)).rejects.toThrow("ledger_io");
        } finally {
            await chmod(folder, 0o700);
        }
        await expect(ledger.tie("ord_never", handle)).resolves.toBeUndefined();
    });

    it("records a payment made elsewhere as spent, once, and says whether a task has an order", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        expect(await ledger.has(task, "ord_hand")).toBe(false);
        await ledger.record(task, "ord_hand", { micros: 50_000, minutes: 10 });
        await ledger.record(task, "ord_hand", { micros: 50_000, minutes: 10 });
        expect(await ledger.has(task, "ord_hand")).toBe(true);
        // An entry that cannot be read is neither there nor absent
        const odd = handleTask(other);
        await mkdir(join(tasks, odd, hash("ord_odd")), { recursive: true, mode: 0o700 });
        expect(await ledger.has(odd, "ord_odd")).toBe("unreadable");
        expect(await new TaskLedger({ dir: tasks }).totals(task)).toEqual({
            micros: 50_000,
            minutes: 10,
        });
    });

    it("settles a start order after it was tied", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        await ledger.claim(orderTask("ord_s"), "ord_s", { micros: 50_000, minutes: 10 }, caps);
        await ledger.tie("ord_s", handle);
        await ledger.settle("ord_s", false);
        expect(await ledger.totals(handleTask(handle))).toEqual({ micros: 0, minutes: 0 });
    });

    it("marks a sandbox whose start could not be tied, for good and as a full task", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        expect(await ledger.untied(handle)).toBe(false);
        await ledger.markUntied(handle);
        await ledger.markUntied(handle);
        expect(await new TaskLedger({ dir: tasks }).untied(handle)).toBe(true);
        expect(await ledger.untied(other)).toBe(false);
        const totals = await ledger.totals(handleTask(handle));
        expect(totals.micros).toBeGreaterThanOrEqual(20_000_000);
        expect(
            await ledger.claim(handleTask(handle), "ord_a", { micros: 1, minutes: 0 }, caps),
        ).toEqual(expect.objectContaining({ kind: "over" }));
    });

    it("counts a file it cannot read as a full task, so nothing more is paid", async () => {
        const ledger = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        await mkdir(join(tasks, task), { recursive: true, mode: 0o700 });
        await writeFile(join(tasks, task, hash("ord_x")), "{");
        const totals = await ledger.totals(task);
        expect(totals.micros).toBeGreaterThanOrEqual(20_000_000);
        expect(totals.minutes).toBeGreaterThanOrEqual(1440);
        expect(await ledger.claim(task, "ord_a", { micros: 1, minutes: 0 }, caps)).toEqual(
            expect.objectContaining({ kind: "over" }),
        );
        // A file whose order does not match its name cannot be read either
        const t2 = handleTask(other);
        await mkdir(join(tasks, t2), { recursive: true, mode: 0o700 });
        await writeFile(
            join(tasks, t2, hash("ord_y")),
            JSON.stringify({ orderId: "ord_z", micros: 1, minutes: 0, state: "spent", at: 0 }),
        );
        expect((await ledger.totals(t2)).micros).toBeGreaterThanOrEqual(20_000_000);
    });

    it("lets at most one of two concurrent orders past a task's cap", async () => {
        const a = new TaskLedger({ dir: tasks });
        const b = new TaskLedger({ dir: tasks });
        const task = handleTask(handle);
        const results = await Promise.all([
            a.claim(task, "ord_a", { micros: 3_000_000, minutes: 10 }, caps),
            b.claim(task, "ord_b", { micros: 3_000_000, minutes: 10 }, caps),
        ]);
        const granted = results.filter((r) => r.kind === "reserved").length;
        expect(granted).toBeLessThanOrEqual(1);
        expect((await a.totals(task)).micros).toBe(granted * 3_000_000);
    });

    it("refuses a ledger folder others can read, and a bad order id", async () => {
        await mkdir(tasks, { mode: 0o755 });
        await chmod(tasks, 0o755);
        const ledger = new TaskLedger({ dir: tasks });
        await expect(
            ledger.claim(handleTask(handle), "ord_a", { micros: 1, minutes: 0 }, caps),
        ).rejects.toThrow("ledger_folder");
        await chmod(tasks, 0o700);
        await expect(
            ledger.claim(handleTask(handle), "../x", { micros: 1, minutes: 0 }, caps),
        ).rejects.toThrow("ledger_order");
        await expect(
            ledger.claim(handleTask(handle), "ord_a", { micros: -1, minutes: 0 }, caps),
        ).rejects.toThrow(RangeError);
        await expect(
            ledger.claim(handleTask(handle), "ord_a", { micros: 1, minutes: 0.5 }, caps),
        ).rejects.toThrow(RangeError);
        await expect(ledger.totals("../x")).rejects.toThrow("ledger_task");
    });

    it("drops stale temp files from a live task, as the daily ledger does", async () => {
        const now = Date.now();
        const ledger = new TaskLedger({ dir: tasks, now: () => now });
        const task = handleTask(handle);
        await mkdir(join(tasks, task), { recursive: true, mode: 0o700 });
        const old = join(tasks, task, `${hash("ord_old")}.1.tmp`);
        const fresh = join(tasks, task, `${hash("ord_new")}.2.tmp`);
        await writeFile(old, "x");
        await writeFile(fresh, "x");
        const then = new Date(now - 11 * 60_000);
        await utimes(old, then, then);
        await ledger.claim(task, "ord_a", { micros: 1, minutes: 0 }, caps);
        expect((await readdir(join(tasks, task))).sort()).toEqual(
            [hash("ord_a"), `${hash("ord_new")}.2.tmp`].sort(),
        );
    });

    it("drops tasks untouched for two days, once an hour", async () => {
        let now = Date.now();
        const ledger = new TaskLedger({ dir: tasks, now: () => now });
        const old = handleTask(other);
        await mkdir(join(tasks, old), { recursive: true, mode: 0o700 });
        await writeFile(join(tasks, old, hash("ord_old")), "x");
        const then = new Date(now - taskRetentionMs - 60_000);
        await utimes(join(tasks, old), then, then);
        await mkdir(join(tasks, "notes"));
        expect(
            await ledger.claim(handleTask(handle), "ord_a", { micros: 1, minutes: 0 }, caps),
        ).toEqual({ kind: "reserved" });
        expect((await readdir(tasks)).sort()).toEqual([handleTask(handle), "notes"].sort());
        await mkdir(join(tasks, old), { mode: 0o700 });
        await utimes(join(tasks, old), then, then);
        await ledger.claim(handleTask(handle), "ord_b", { micros: 1, minutes: 0 }, caps);
        expect(await readdir(tasks)).toContain(old);
        now += 61 * 60_000;
        await ledger.claim(handleTask(handle), "ord_c", { micros: 1, minutes: 0 }, caps);
        expect(await readdir(tasks)).not.toContain(old);
    });
});
