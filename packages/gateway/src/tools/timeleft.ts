// The time a sandbox has left, named on exec, job and file results once its deadline is near
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { PlacementState, type Placement } from "../gen/bugnet/router/v1/router_pb.ts";
import type { Budget, Deps } from "./common.ts";
import { extensionView, type ExtensionView } from "./extend.ts";

// Under this much time left, a result says so and names an extension, as x402 hints nudge
export const nearDeadlineMs = 3 * 60_000;
// One look may take this long, so a slow router never holds a result back
const lookMs = 2_000;
// Less of the call's plan than this left skips the look, as x402 hints do
const minLeftMs = 1_000;

function leftText(ms: number): string {
    return ms >= 60_000 ? `${Math.floor(ms / 60_000)} min` : "Under 1 min";
}

// The package's own extension first, since that is what bugnet_status offers first
function pick(options: readonly ExtensionView[], packageId: string): ExtensionView | undefined {
    const offered = options.filter((o) => o.available);
    return offered.find((o) => o.packageId === `${packageId}-more`) ?? offered[0];
}

async function extensions(
    deps: Deps,
    handle: string,
    timeoutMs: () => number,
): Promise<ExtensionView[] | null> {
    try {
        const res = await deps.router.listExtensions({ handle }, { timeoutMs: timeoutMs() });
        return res.options.map(extensionView);
    } catch {
        return null;
    }
}

async function nudge(
    deps: Deps,
    handle: string,
    p: Placement | undefined,
    timeoutMs: () => number,
): Promise<string> {
    if (p?.state !== PlacementState.READY || !p.deadline) return "";
    const ms = timestampDate(p.deadline).getTime() - deps.now();
    if (ms <= 0 || ms >= nearDeadlineMs) return "";
    const left = leftText(ms);
    const options = await extensions(deps, handle, timeoutMs);
    if (options === null) {
        return `${left} left. bugnet_status lists the extensions and their prices.`;
    }
    const ext = pick(options, p.packageId);
    if (!ext) {
        const tail = "Download what you need before then.";
        return `${left} left, and this sandbox cannot be extended. ${tail}`;
    }
    return `${left} left. Extend with ${ext.packageId} for ${ext.priceUsd} before then.`;
}

// Asked only after the tool's own call worked, so a failed call never looks the sandbox up
export async function timeLeftLine(deps: Deps, handle: string, budget?: Budget): Promise<string> {
    if (budget && budget.left() < minLeftMs) return "";
    const timeoutMs = () => (budget ? budget.ms(lookMs) : lookMs);
    try {
        const res = await deps.router.getPlacement({ handle }, { timeoutMs: timeoutMs() });
        return await nudge(deps, handle, res.placement, timeoutMs);
    } catch {
        return "";
    }
}
