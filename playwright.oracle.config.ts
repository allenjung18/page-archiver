import { defineConfig } from "@playwright/test";
import base from "./playwright.config.ts";

export default defineConfig({
  ...base,
  testDir: "test/oracle",
  outputDir: "test-results/oracle",
  globalSetup: "./test/oracle/setup.ts",
  globalTeardown: "./test/oracle/table.ts",
});
