import { expect, it } from "vitest";
import { localRef } from "./fragment.ts";

it.each([
  ["soft", "url(#soft)"],
  ['a"b', String.raw`url("#a\22 b")`],
  ["a\\b", String.raw`url("#a\5c b")`],
  ["a\nb", String.raw`url("#a\a b")`],
  ["a\rb", String.raw`url("#a\d b")`],
  ["a\fb", String.raw`url("#a\c b")`],
])("writes the id %j so that no character of it ends the string", (id, css) => {
  expect(localRef(id)).toBe(css);
});
