// Answers for a start that buys a window of minutes in one payment
import { Code, ConnectError } from "@connectrpc/connect";
import type { PaidOrder } from "../payments/port.ts";
import {
    GatewayError,
    errorMetadata,
    errorReason,
    fromRouter,
    priceChangedText,
} from "../router.ts";
import { abandonedFields } from "./orders.ts";

function startOver(own: number | null): string {
    return (
        `Call bugnet_start without minutes${own !== null ? ` for ${own} min` : ""}, then ` +
        "bugnet_extend if the work runs over"
    );
}

export function windowsOff(own: number): GatewayError {
    return new GatewayError(
        "invalid",
        `start: this server sells ${own} min per payment now, so nothing was charged. ` +
            startOver(null),
    );
}

export function windowNotOpen(minutes: number, own: number): GatewayError {
    return new GatewayError(
        "invalid",
        `start: one payment for ${minutes} min is not available yet, so nothing was charged. ` +
            startOver(own),
    );
}

export function windowInvalid(packageId: string, minutes: number, own: number): GatewayError {
    return new GatewayError(
        "invalid",
        `start: ${packageId} sells no ${minutes}-minute window, so nothing was charged. ` +
            startOver(own),
    );
}

// A payment step without the window's minutes means a Payments that sells the package's own
export function windowNotHeld(minutes: number, own: number): GatewayError {
    return new GatewayError(
        "invalid",
        `start: the payment service does not sell ${minutes}-minute windows yet, so nothing was ` +
            `charged. ${startOver(own)}`,
    );
}

export function paidWithoutWindow(orderId: string, minutes: number): GatewayError {
    return new GatewayError(
        "invalid",
        `start: order ${orderId} was paid, but the payment service does not sell ` +
            `${minutes}-minute windows yet, so it starts nothing and its payment is refunded ` +
            "automatically. Do not pay it again. Call bugnet_start without minutes once the user " +
            "agrees to its price, then bugnet_extend if the work runs over",
        null,
        null,
        abandonedFields(orderId),
    );
}

// Decimal strings, so a longest window of 0 reads as none free and never as a window
function metaMinutes(meta: Record<string, string>, key: string, zero = false): number | null {
    const raw = meta[key] ?? "";
    if (!/^\d{1,5}$/.test(raw)) return null;
    const n = Number(raw);
    return n > 0 || zero ? n : null;
}

const packageShape = /^[a-z0-9][a-z0-9-]{0,63}$/;

const refusedAtStart = new Set(["WINDOW_INVALID", "EXCEEDS_LIFETIME"]);

// The router records a window it cannot start as failed and refundable, and refunds it at once
export function windowRefusedAtStart(e: unknown, order: PaidOrder): GatewayError | null {
    if (order.minutes === undefined || !(e instanceof ConnectError)) return null;
    if (!refusedAtStart.has(errorReason(e) ?? "")) return null;
    const meta = errorMetadata(e);
    const minutes = metaMinutes(meta, "minutes") ?? order.minutes;
    const max = metaMinutes(meta, "max_window_minutes", true);
    const pkg = packageShape.test(meta.package_id ?? "") ? (meta.package_id as string) : null;
    const id = order.orderId;
    const next =
        max !== null && max > 0
            ? `The longest window now is ${max} min, so call bugnet_start with minutes ${max} or ` +
              "less once the user agrees to its price"
            : max === 0
              ? `No server can take a window${pkg !== null ? ` of ${pkg}` : ""} now, so call ` +
                "bugnet_start again without orderId in a minute, once the user agrees to its price"
              : "No server can take a longer window now, so call bugnet_start without minutes " +
                "once the user agrees to its price, then bugnet_extend if the work runs over";
    return new GatewayError(
        "invalid",
        `start: the ${minutes}-minute window of order ${id} could not start, so its payment is ` +
            `refunded automatically. Do not pay it again. ${next}`,
        null,
        errorReason(e),
        { ...abandonedFields(id), ...(max !== null ? { maxWindowMinutes: max } : {}) },
    );
}

// Names the window, so the agent quotes that window again rather than the package's own minutes
export function windowPriceChanged(e: unknown, order: PaidOrder): GatewayError | null {
    if (order.minutes === undefined || !(e instanceof ConnectError)) return null;
    if (errorReason(e) !== "PRICE_CHANGED" || e.code !== Code.FailedPrecondition) return null;
    const meta = errorMetadata(e);
    const minutes = metaMinutes(meta, "minutes") ?? order.minutes;
    const err = fromRouter(e, "start");
    return new GatewayError(
        err.kind,
        `start: ${priceChangedText(meta, "start", minutes)}`,
        err.retryAfterMs,
        err.reason,
    );
}
