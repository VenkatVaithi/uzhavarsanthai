import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./artifacts/farm-market/src", import.meta.url)) },
  },
  esbuild: {
    jsx: "automatic",
  },
  test: {
    clearMocks: true,
    include: ["artifacts/**/*.test.{ts,tsx}"],
  },
});