import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: [
            "packages/*/src/**/*.test.ts",
            "packages/*/test/**/*.test.ts",
            "eslint/*.test.js",
        ],
        testTimeout: 20_000,
    },
});
