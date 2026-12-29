import { defineConfig } from "@playwright/test";
import base from "./playwright.config.ts";

const rest = { ...base };
delete rest.webServer;

export default defineConfig({
  ...rest,
  testDir: "test/smoke",
  outputDir: "test-results/smoke",
  workers: 2,
  globalSetup: "./test/smoke/setup.ts",
  globalTeardown: "./test/smoke/table.ts",
});
