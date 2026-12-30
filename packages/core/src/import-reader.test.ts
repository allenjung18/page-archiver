import { expect, it, vi } from "vitest";
import { importHtml } from "./import.ts";
import { UnsettledHtmlError } from "./sanitize.ts";

const failure = vi.hoisted(() => ({ make: (): Error => new Error("unset") }));
vi.mock("./extras/reader.ts", async (original) => ({
  ...(await original<object>()),
  extractReader: () => ({}),
  renderReader: () => {
    throw failure.make();
  },
}));

const save = () => importHtml("<!doctype html><title>T</title><p>Text.", { url: "https://made.test/p" });

it("keeps the page and says so when only its reader copy never settles", () => {
  failure.make = () => new UnsettledHtmlError("refused: the HTML reads differently");
  const { reader, meta } = save();
  expect(reader).toBeUndefined();
  expect(meta.warnings).toContain("no reader copy: refused: the HTML reads differently");
});

it("does not hide any other failure of the reader copy", () => {
  failure.make = () => new Error("a bug");
  expect(save).toThrow("a bug");
});
