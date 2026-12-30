// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { snapshot } from "./snapshot.ts";

beforeEach(() => {
  document.body.innerHTML = "";
});

it("writes the first line break of a <pre> and a <textarea> twice, as an HTML parser drops one, in a template too", () => {
  document.body.innerHTML = `<pre></pre><textarea></textarea><template><pre></pre></template><pre>three</pre>`;
  const inTemplate = document.querySelector("template")!.content.firstElementChild!;
  for (const el of [...Array.from(document.querySelectorAll("pre, textarea")).slice(0, 2), inTemplate]) el.textContent = "\n  one";
  const twice = "\n\n  one";
  expect(snapshot().html).toContain(`<pre>${twice}</pre><textarea>${twice}</textarea><template><pre>${twice}</pre></template><pre>three</pre>`);
});

describe("a value attribute written on a textarea or a select", () => {
  const card = "4111 1111 1111 1111";
  it.each([
    ["a secret textarea", `<textarea name="passcode" value="copied"></textarea>`, "typed", null],
    ["a secret select", `<select name="card-cvc" value="copied"><option>a</option></select>`, "a", null],
    ["a textarea with a typed card number", `<textarea name="note" value="copied"></textarea>`, card, null],
    ["a textarea that no longer shows the card number", `<textarea name="note" value="${card}"></textarea>`, "ends in 1111", null],
    ["an ordinary textarea", `<textarea name="note" value="copied"></textarea>`, "typed", "copied"],
    ["a textarea with a type, which it does not have", `<textarea type="password" value="copied"></textarea>`, "typed", "copied"],
    ["a select that shows a card number", `<select value="copied"><option>${card}</option></select>`, card, "copied"],
    ["an ordinary select", `<select name="size" value="copied"><option>a</option></select>`, "a", "copied"],
  ])("of %s", (_what, markup, shown, written) => {
    document.body.innerHTML = markup;
    const field = document.body.firstElementChild as unknown as HTMLTextAreaElement | HTMLSelectElement;
    field.value = shown;
    const out = new DOMParser().parseFromString(snapshot().html, "text/html");
    expect(out.querySelector("textarea, select")!.getAttribute("value")).toBe(written);
  });
});
