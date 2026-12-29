import { defineConfig } from "vitest/config";

// better-sqlite3 is a native N-API addon shipped as a prebuilt `.node` binary.
// Under pnpm's nested store Vite's SSR transform can try to process it, which
// crashes the test worker ("Worker exited unexpectedly") on some Node versions.
// Force it to be loaded as a true external via Node's require, and run the
// suite in a single stable fork to avoid native-addon worker teardown races.
export default defineConfig({
  test: {
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
    server: {
      deps: {
        external: ["better-sqlite3"],
      },
    },
  },
});
