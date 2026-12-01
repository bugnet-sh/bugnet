function timeMs(run: () => void): number {
    const started = performance.now();
    run();
    return performance.now() - started;
}

// How many times longer work takes on an input factor times bigger, whatever the machine's speed
export function growth<T>(
    make: (size: number) => T,
    work: (input: T) => void,
    size: number,
    factor: number,
): number {
    const small = make(size);
    const big = make(size * factor);
    // Warm runs first, so the timed ones compare the same compiled code
    work(small);
    work(big);
    // Interleaved runs share any load, and the fastest of each drops the time a busy machine adds
    let fastSmall = Infinity;
    let fastBig = Infinity;
    for (let round = 0; round < 5; round++) {
        fastSmall = Math.min(
            fastSmall,
            timeMs(() => work(small)),
        );
        fastBig = Math.min(
            fastBig,
            timeMs(() => work(big)),
        );
    }
    return fastBig / fastSmall;
}
