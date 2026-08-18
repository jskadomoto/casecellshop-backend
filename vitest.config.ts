import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/main.ts", "src/**/*.d.ts"],
      thresholds: {
        lines: 90,
        branches: 85,
        functions: 90,
        "src/domain/**": { lines: 100, branches: 100, functions: 100 },
        "src/app/**": { lines: 100, branches: 100, functions: 100 },
      },
    },
  },
});
