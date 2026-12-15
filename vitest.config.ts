import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // A test that loads a page or layout needs its JSX compiled. tsconfig says react-jsx (Next 16 requires it) and vitest
  // follows tsconfig, so this only says the same again, in case tsconfig changes (with "preserve" the tests would fail).
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 20000,
  },
});
