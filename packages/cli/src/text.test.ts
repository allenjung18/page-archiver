import { expect, it } from "vitest";
import { size } from "./text.ts";

it.each([
  [0, "1 KB"],
  [2048, "2 KB"],
  [1048063, "1023 KB"],
  [1048064, "1.0 MB"],
  [1572864, "1.5 MB"],
])("%i bytes is written as %s", (bytes, text) => {
  expect(size(bytes)).toBe(text);
});
