import { chromium } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { openBrowser } from "./browser.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const context = { close: async () => {} } as never;
const HANDLED = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };

it.each([
  ["a new browser", {}],
  ["a profile", { profileDir: "profile" }],
])("%s leaves the stop signals to a caller that asks for them, and only then", async (_, opts) => {
  const launch = vi.spyOn(chromium, "launch").mockResolvedValue({ newContext: async () => context } as never);
  const persistent = vi.spyOn(chromium, "launchPersistentContext").mockResolvedValue(context);
  await openBrowser({ ...opts, keepOnSignal: true });
  await openBrowser(opts);
  const [asked, plain] = [...launch.mock.calls.map(([o]) => o), ...persistent.mock.calls.map(([, o]) => o)];
  expect(asked).toMatchObject(HANDLED);
  expect(Object.keys(plain!)).not.toContain("handleSIGINT");
});
