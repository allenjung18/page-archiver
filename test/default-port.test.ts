import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_SERVER } from "../packages/extension/src/server.ts";
import { DEFAULT_HOST, DEFAULT_PORT } from "../packages/server/src/index.ts";

it("the extension and the help of pa name the address pa serve listens on by default", async () => {
  const address = `http://${DEFAULT_HOST}:${DEFAULT_PORT}/`;
  expect(DEFAULT_SERVER).toBe(address);
  const { argv, exitCode } = process;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => {
    log.mockRestore();
    Object.assign(process, { argv, exitCode });
  });
  process.argv = ["node", "pa", "help"];
  await import("../packages/cli/src/index.ts");
  expect(log.mock.calls.flat().join("\n")).toContain(` ${address},`);
});
