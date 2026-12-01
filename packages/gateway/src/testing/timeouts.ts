import { vi } from "vitest";

export interface ArmedTimeout {
    ms: number;
    signal: AbortSignal;
}

// Every AbortSignal.timeout armed from here on, so a test names the cap that ended a wait
export function armedTimeouts(): ArmedTimeout[] {
    const armed: ArmedTimeout[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        const signal = real(ms);
        armed.push({ ms, signal });
        return signal;
    });
    return armed;
}

// The length of the armed timeout a wait ended on, found by its abort reason, which is unique
export function endedAfter(armed: readonly ArmedTimeout[], reason: unknown): number | undefined {
    return armed.find((t) => t.signal.aborted && t.signal.reason === reason)?.ms;
}
