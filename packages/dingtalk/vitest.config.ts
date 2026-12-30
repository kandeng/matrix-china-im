import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Tests resolve @matrix-china-im/core to its SOURCE so the suite runs against the
// live core implementation (no dependency on core/dist being built first).
const coreSource = fileURLToPath(
  new URL("../core/src/index.ts", import.meta.url),
);

export default defineConfig({
  resolve: {
    alias: {
      "@matrix-china-im/core": coreSource,
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
