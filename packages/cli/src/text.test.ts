import { expect, it } from "vitest";
import { printable, printableLines, size } from "./text.ts";

it.each([
  [0, "1 KB"],
  [2048, "2 KB"],
  [1048063, "1023 KB"],
  [1048064, "1.0 MB"],
  [1572864, "1.5 MB"],
])("%i bytes is written as %s", (bytes, text) => {
  expect(size(bytes)).toBe(text);
});

it.each([
  ["a colour", "\u001b[31mred", " [31mred"],
  ["a NUL, a bell and a delete", "a\u0000b\u0007c\u007fd", "a b c d"],
  ["a one-character sequence start", "a\u009bb\u0085c", "a b c"],
  ["a line break", "a\r\nb", "a  b"],
  ["plain text", "Kelp – 海帯 👩‍🌾", "Kelp – 海帯 👩‍🌾"],
])("text with %s holds no control character once printable", (_, text, printed) => {
  expect(printable(text)).toBe(printed);
});

it("keeps the line breaks of a message of more than one line", () => {
  expect(printableLines("Call log:\n\u001b[2m  - waiting\u0007now\u001b[22m")).toBe("Call log:\n  - waiting now");
});
