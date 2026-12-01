// The one line that tells the agent and the user why this computer's wallet left an order unpaid
import { usdText, type PayOutcome } from "./pay.ts";

export type NotPaid =
    | { kind: "outcome"; outcome: Exclude<PayOutcome, { kind: "paid" }> }
    // One of the bridge's own checks on the payment step, the link's origin, path and memo aside
    | {
          kind: "check";
          check: string;
          askedMicros: number;
          confirmedMicros: number | null;
          // With no wallet nothing here tried to pay, so the line names the order instead
          wallet?: false;
      }
    | { kind: "tried" }
    // The order's link went to the user before pay ran, so pay never runs on it
    | { kind: "linked" }
    // The order expires too soon to wait for Touch ID and still leave time for its link
    | { kind: "short" };

// A refusal travels from Payments through pay, so only a plain code reaches the agent
function code(reason: string): string {
    return /^[a-z0-9_]{1,64}$/.test(reason) ? reason : "unknown";
}

function outcomeCause(outcome: NotPaid & { kind: "outcome" }): string {
    const o = outcome.outcome;
    if (o.kind === "unknown") {
        if (o.by === "pay") return "Touch ID was cancelled or not answered, or pay gave no answer";
        if (o.by === "key") return "the wallet key got no clear answer from Payments";
        return "the wallet gave no clear answer";
    }
    const reason = code(o.reason);
    if (reason === "key_payment_cap") return `the price is above max_payment_usd (${reason})`;
    if (reason === "key_daily_cap") return `it would pass today's daily_usd (${reason})`;
    if (reason.startsWith("key_")) return `the wallet key could not pay it (${reason})`;
    if (o.kind === "unavailable") {
        if (reason === "start") return "pay could not be started";
        if (reason === "autopay_ledger") {
            return "autopay could not read or write its task ledger in ~/.config/bugnet/tasks";
        }
        if (reason === "autopay_minutes") {
            return "autopay could not tell how many paid minutes the order buys";
        }
        if (reason === "autopay_task")
            return "autopay could not tell which sandbox the order is for";
        if (reason === "autopay_status") return "autopay could not read the sandbox's paid time";
        if (reason === "autopay_terms") {
            return (
                "autopay could not tell what an order paid by hand cost, so it stopped paying " +
                "for this sandbox"
            );
        }
        if (reason === "autopay_not_owned") {
            return "autopay pays only for sandboxes this bridge started";
        }
        if (reason === "no_curl") return "this pay has no curl tool";
        return `the wallet could not pay it (${reason})`;
    }
    if (reason === "payment_invalid") {
        return (
            `Payments refused the payment as invalid (${reason}), most often because the ` +
            "wallet holds too little USDC"
        );
    }
    return `Payments refused the payment (${reason})`;
}

function checkCause(why: NotPaid & { kind: "check" }): string {
    switch (why.check) {
        case "price":
            return why.confirmedMicros === null
                ? "the call named no confirmed price"
                : `the order asks ${usdText(why.askedMicros)} USDC, more than the confirmed ` +
                      usdText(why.confirmedMicros);
        case "pay_to":
            return "the order pays a wallet that ~/.config/bugnet/mcp.toml does not pin";
        case "network":
            return "the order is not for USDC on Solana mainnet";
        default:
            return `the order failed the bridge's ${code(why.check)} check`;
    }
}

// The same checks, said of Bugnet's order when this computer has no wallet to pay it
function orderCheckLine(why: NotPaid & { kind: "check" }): string {
    switch (why.check) {
        case "price":
            return why.confirmedMicros === null
                ? "The call named no confirmed price."
                : `Bugnet's order asks ${usdText(why.askedMicros)} USDC, more than the ` +
                      `confirmed ${usdText(why.confirmedMicros)}.`;
        case "pay_to":
            return "Bugnet's order pays a wallet that ~/.config/bugnet/mcp.toml does not pin.";
        case "network":
            return "Bugnet's order is not for USDC on Solana mainnet.";
        default:
            return `Bugnet's order failed the bridge's ${code(why.check)} check.`;
    }
}

export function notPaidLine(why: NotPaid): string {
    if (why.kind === "check" && why.wallet === false) return orderCheckLine(why);
    const cause =
        why.kind === "outcome"
            ? outcomeCause(why)
            : why.kind === "check"
              ? checkCause(why)
              : why.kind === "tried"
                ? "it already tried this order, and never tries one twice"
                : why.kind === "short"
                  ? "the order expires too soon to wait for Touch ID"
                  : "the order's pay link was already given out, so it is paid only there";
    return `The wallet on this computer did not pay: ${cause}.`;
}
