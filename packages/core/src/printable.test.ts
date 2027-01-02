import { expect, it } from "vitest";
import { printable, printableLines } from "./printable.ts";

it.each([
  ["a colour", "\u001b[31mred", " [31mred"],
  ["a NUL, a bell and a delete", "a\u0000b\u0007c\u007fd", "a b c d"],
  ["a one-character sequence start", "a\u009bb\u0085c", "a b c"],
  ["a line break", "a\r\nb", "a  b"],
  ["an override, an embedding and an isolate of the text direction", "a\u202eb\u202ac\u202cd\u2066e\u2069f", "a b c d e f"],
  ["right-to-left words and their marks", "\u200fשלום \u061cمرحبا\u200e", "\u200fשלום \u061cمرحبا\u200e"],
  ["plain text", "Kelp – 海帯 👩‍🌾", "Kelp – 海帯 👩‍🌾"],
])("text with %s holds no control character once printable", (_, text, printed) => {
  expect(printable(text)).toBe(printed);
});

it("keeps the line breaks of a message of more than one line", () => {
  expect(printableLines("Call log:\n\u001b[2m  - waiting\u0007now\u001b[22m")).toBe("Call log:\n  - waiting now");
});
