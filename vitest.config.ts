import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";

export default defineConfig({
  plugins: [preact()],
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test/webLocks.ts"],
    // Node 22+ ships an experimental global localStorage that otherwise
    // shadows happy-dom's implementation (missing e.g. .clear()).
    execArgv: ["--no-experimental-webstorage"],
    // The escrow suites sign and verify tens of thousands of Ed25519 wires.
    // Alone they finish in seconds, but under the full parallel run they get
    // CPU-starved past the 5 s default, so allow a generous ceiling.
    testTimeout: 30_000,
  },
});
