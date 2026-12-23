import { basename } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// The slowest files start first. Without a result cache, as on CI, vitest orders files by size.
const SLOW = ["recovery", "offline", "fuzz-swap", "fuzz-random", "integration", "fuzz", "plugins", "conflicts"];

class SlowFirst extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const rank = (file: TestSpecification) => {
      const at = SLOW.indexOf(basename(file.moduleId, ".test.ts"));
      return at < 0 ? SLOW.length : at;
    };
    return (await super.sort(files)).sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/setup.ts"],
    testTimeout: 600000,
    hookTimeout: 180000,
    maxWorkers: 8,
    sequence: { sequencer: SlowFirst },
  },
});
