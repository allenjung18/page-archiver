import type { Frame, Page } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { FRAME_DEADLINE_MS } from "./answers.ts";
import { dismissConsent } from "./consent.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("passes over a frame that stops answering while its buttons are looked for, but waits for the page", async () => {
  vi.useFakeTimers();
  const page = { waitForTimeout: async () => undefined } as unknown as Page;
  const click = vi.fn(async () => undefined);
  const warnings: string[] = [];
  const frame = (isVisible: () => Promise<boolean>, evaluate: () => Promise<unknown>) =>
    ({ page: () => page, url: () => "data:text/html,s3cret", evaluate, locator: () => ({ count: async () => 1, first: () => ({ isVisible, click }) }) }) as unknown as Frame;
  const never = () => new Promise<never>(() => undefined);
  let silent = false;
  let wake: (visible: boolean) => void = () => undefined;
  const main = frame(() => new Promise((resolve) => setTimeout(() => resolve(true), 2 * FRAME_DEADLINE_MS)), never);
  const stuck = frame(() => ((silent = true), new Promise((resolve) => (wake = resolve))), () => (silent ? never() : Promise.resolve(0)));
  const last = frame(async () => true, async () => 0);
  Object.assign(page, { frames: () => [main, stuck, last], mainFrame: () => main });
  const clicked = dismissConsent(page, (m) => warnings.push(m), ["#no"]);
  await vi.advanceTimersByTimeAsync(5 * FRAME_DEADLINE_MS);
  expect(await clicked).toEqual(["#no", "#no"]);
  expect(warnings).toEqual(["frame data:text/html: did not answer within 5 s; its consent buttons were passed over"]);
  wake(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(click, "the frame that was passed over answers after all").toHaveBeenCalledTimes(2);
});

function pageWith(buttons: Record<string, boolean>, countFails = false) {
  const asked: string[] = [];
  const click = vi.fn(async () => undefined);
  const page = { waitForTimeout: async () => undefined } as unknown as Page;
  const locator = (selector: string) => {
    const count = async () => {
      asked.push(selector);
      if (countFails) throw new Error("the frame has moved on");
      return selector.split(", ").filter((s) => s in buttons).length;
    };
    return { count, first: () => ({ isVisible: async () => (asked.push(selector), buttons[selector] ?? false), click }) };
  };
  const frame = { page: () => page, url: () => "", locator } as unknown as Frame;
  Object.assign(page, { frames: () => [frame], mainFrame: () => frame });
  return { page, asked, click };
}

const LISTED = ["#no", "#later", "#yes"];

it("asks a frame that has none of the buttons once, not once for each", async () => {
  const { page, asked } = pageWith({});
  expect(await dismissConsent(page, () => undefined, LISTED)).toEqual([]);
  expect(asked).toHaveLength(1);
});

it.each<[string, Record<string, boolean>, boolean, string[]]>([
  ["clicks the only one there is, the first of the list", { "#no": true }, false, ["#no"]],
  ["clicks the only one there is, the last of the list", { "#yes": true }, false, ["#yes"]],
  ["clicks only the button listed first", { "#yes": true, "#no": true }, false, ["#no"]],
  ["clicks the next one when the first is hidden", { "#no": false, "#yes": true }, false, ["#yes"]],
  ["clicks none that is hidden", { "#yes": false }, false, []],
  ["looks for each button when the frame could not say whether it has any", { "#yes": true }, true, ["#yes"]],
])("%s", async (_, buttons, countFails, expected) => {
  const { page, click } = pageWith(buttons, countFails);
  expect(await dismissConsent(page, () => undefined, LISTED)).toEqual(expected);
  expect(click).toHaveBeenCalledTimes(expected.length);
});
