import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The running updater passes its environment to the candidate's npm test.
// Limit worker fan-out on shared hosts while the old Web service is still live.
const selfUpdate = Boolean(process.env.CODEX_WEB_UPDATE_RESTART_COMMAND_JSON);

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: selfUpdate ? Math.max(1, Math.min(4, availableParallelism() - 1)) : undefined,
  },
});
