// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { snapshot } from "./snapshot.ts";

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("a value attribute written on a textarea or a select", () => {
  const card = "4111 1111 1111 1111";
  it.each([
    ["a secret textarea", `<textarea name="passcode" value="copied"></textarea>`, "typed", null],
    ["a secret select", `<select name="card-cvc" value="copied"><option>a</option></select>`, "a", null],
    ["a textarea with a typed card number", `<textarea name="note" value="copied"></textarea>`, card, null],
    ["a textarea that no longer shows the card number", `<textarea name="note" value="${card}"></textarea>`, "ends in 1111", null],
    ["an ordinary textarea", `<textarea name="note" value="copied"></textarea>`, "typed", "copied"],
    ["an ordinary select", `<select name="size" value="copied"><option>a</option></select>`, "a", "copied"],
  ])("of %s", (_what, markup, shown, written) => {
    document.body.innerHTML = markup;
    const field = document.body.firstElementChild as unknown as HTMLTextAreaElement | HTMLSelectElement;
    field.value = shown;
    const out = new DOMParser().parseFromString(snapshot().html, "text/html");
    expect(out.querySelector("textarea, select")!.getAttribute("value")).toBe(written);
  });
});
