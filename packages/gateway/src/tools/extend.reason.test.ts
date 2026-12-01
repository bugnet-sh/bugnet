import { Code } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";
import { PlacementState } from "../gen/bugnet/router/v1/router_pb.ts";
import {
    callTool,
    connectTools,
    fakeRouter,
    packageOption,
    placement,
    routerError,
    testDeps,
    testHandle,
    type RouterImpl,
} from "../testing/harness.ts";

const args = { handle: testHandle, packageId: "more-10m", confirmPriceUsd: "0.04" };

async function extend(impl: RouterImpl, toolUseId?: string) {
    const client = await connectTools(testDeps({ router: fakeRouter(impl) }));
    return callTool(client, "bugnet_extend", args, toolUseId ? { toolUseId } : {});
}

describe("bugnet_extend past the longest run time", () => {
    it("names the refusal in a field, so a client never reads the text", async () => {
        const r = await extend({
            checkExtendPlacement() {
                throw routerError(Code.FailedPrecondition, "EXCEEDS_LIFETIME");
            },
        });
        expect(r.isError).toBe(true);
        expect(r.text).toBe(
            "extend: that would pass the longest time a sandbox can run, download what you need " +
                "before the deadline.",
        );
        expect(r.structured).toEqual({ message: r.text, reason: "exceeds_lifetime" });
    });

    it("names it the same way when the router refuses the paid extension", async () => {
        const r = await extend(
            {
                checkExtendPlacement: () => ({
                    placement: placement(PlacementState.READY),
                    package: packageOption("more-10m", 40_000n),
                }),
                extendPlacement() {
                    throw routerError(Code.FailedPrecondition, "EXCEEDS_LIFETIME");
                },
            },
            "toolu_extend_lifetime",
        );
        expect(r.isError).toBe(true);
        expect(r.structured).toEqual({
            message: r.text,
            orderId: "toolu_extend_lifetime",
            refusal: "abandoned",
            reason: "exceeds_lifetime",
        });
    });
});
