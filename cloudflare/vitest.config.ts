import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/*.test.ts"] } },
      {
        // Needs Docker and the bot's image (2 GB). `npm run test:e2e`.
        test: {
          name: "e2e", include: ["test/e2e/*.test.ts"], globalSetup: "test/e2e/setup.ts", fileParallelism: false,
          testTimeout: 90_000, hookTimeout: 90_000,
        },
      },
    ],
  },
})
