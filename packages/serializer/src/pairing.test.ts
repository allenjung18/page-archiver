// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { snapshot } from "./snapshot.ts";

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

const copy = () => new DOMParser().parseFromString(snapshot().html, "text/html");

describe("an element a script put where the parser puts only text", () => {
  const fields = `<input id="p" type="password" value="hunter2"><input id="c" name="cvc" value="123"><input id="q" value="old"><p id="end">x</p>`;

  function check(root: ParentNode, written: () => ParentNode): void {
    (root.querySelector("#q") as HTMLInputElement).value = "typed";
    const out = written();
    expect(out.querySelector("#p")!.hasAttribute("value")).toBe(false);
    expect(out.querySelector("#c")!.hasAttribute("value")).toBe(false);
    expect(out.querySelector("#q")!.getAttribute("value")).toBe("typed");
    expect(out.querySelector("#end")!.hasAttribute("value")).toBe(false);
  }

  const fill = (root: ParentNode, holder: string) => {
    const el = root.querySelector(holder)!;
    el.append(document.createElement("span"));
    if (holder === "style") (el as HTMLStyleElement).sheet!.insertRule("b { color: red; }", 0);
  };

  it.each([
    ["textarea", `<textarea>text</textarea>`],
    ["style", `<style>p { margin: 0px; }</style>`],
  ])("in a <%s> leaves every later field with its own state", (holder, markup) => {
    document.body.innerHTML = markup + fields;
    fill(document.body, holder);
    check(document.body, copy);
  });

  it.each([
    ["textarea", `<textarea>text</textarea>`],
    ["style", `<style>p { margin: 0px; }</style>`],
  ])("in a <%s> of a shadow tree leaves every later field with its own state", (holder, markup) => {
    document.body.innerHTML = `<div></div>`;
    const root = document.querySelector("div")!.attachShadow({ mode: "open" });
    root.innerHTML = markup + fields;
    fill(root, holder);
    check(root, () => copy().querySelector("template")!.content);
  });
});

describe("a page that changes while it is copied", () => {
  it.each<[string, (last: Element) => void]>([
    ["another element takes a place", (last) => last.replaceWith(document.createElement("b"))],
    ["another element of the same name takes a place", (last) => last.replaceWith(document.createElement("i"))],
    ["the page has fewer elements than its copy", (last) => last.remove()],
    ["the page has more elements than its copy", (last) => last.after(document.createElement("i"))],
  ])("is not written: %s", (_what, change) => {
    document.body.innerHTML = `<input><i></i>`;
    const last = document.querySelector("i")!;
    let read = false;
    Object.defineProperty(document.querySelector("input"), "value", {
      get: () => {
        if (!read) change(last);
        read = true;
        return "";
      },
    });
    expect(() => snapshot()).toThrow("the page changed while it was being copied");
  });

  it("keeps a text out that was secret when the walk came to it", () => {
    document.body.innerHTML = `<textarea name="pin">1234</textarea><input>`;
    Object.defineProperty(document.querySelector("input"), "value", {
      get: () => {
        document.querySelector("textarea")!.removeAttribute("name");
        return "";
      },
    });
    expect(copy().querySelector("textarea")!.textContent).toBe("");
  });

  it("is told by the element's own name, not by a field named localName", () => {
    document.body.innerHTML = `<form></form>`;
    const form = document.querySelector("form")!;
    Object.defineProperty(form, "localName", { value: document.createElement("input") });
    expect(copy().querySelector("form")).not.toBeNull();
  });
});

describe("the value attribute of a custom element", () => {
  it.each([
    ["a password type", `<x-field type="PassWord" value="v"></x-field>`, null],
    ["a one-time code", `<x-field autocomplete="one-time-code" value="v"></x-field>`, null],
    ["a card number", `<x-field value="4111 1111 1111 1111"></x-field>`, null],
    ["a secret name", `<x-field name="cvc" value="v"></x-field>`, null],
    ["a secret label beside it", `<label for="f">Password</label><x-field id="f" value="v"></x-field>`, null],
    ["a secret label around it", `<label>Password <x-field value="v"></x-field></label>`, null],
    ["an ordinary label", `<label for="f">City</label><label for="g">Password</label><x-field id="f" value="v"></x-field>`, "v"],
    ["an empty id, beside a secret label for nothing", `<label for="">Password</label><x-field id="" value="v"></x-field>`, "v"],
    ["a button's type", `<x-field type="submit" name="password-reset" value="v"></x-field>`, "v"],
    ["a checkbox's type", `<x-field type="checkbox" name="show-password" value="v"></x-field>`, "v"],
  ])("with %s", (_what, markup, written) => {
    document.body.innerHTML = markup;
    expect(copy().querySelector("x-field")!.getAttribute("value")).toBe(written);
  });

  it("is dropped for a secret label in the same shadow tree", () => {
    document.body.innerHTML = `<div></div>`;
    const root = document.querySelector("div")!.attachShadow({ mode: "open" });
    root.innerHTML = `<label for="f">Password</label><x-field id="f" value="v"></x-field>`;
    expect(copy().querySelector("template")!.content.querySelector("x-field")!.hasAttribute("value")).toBe(false);
  });

  it("has a rule of its own: a button without a type keeps its value", () => {
    document.body.innerHTML = `<button name="password-reset" value="v"></button>`;
    expect(copy().querySelector("button")!.getAttribute("value")).toBe("v");
  });

  it("is kept on an element whose own labels are not label elements", () => {
    document.body.innerHTML = `<x-chart value="v"></x-chart>`;
    Object.defineProperty(document.querySelector("x-chart"), "labels", { value: ["Jan", "Feb"] });
    expect(copy().querySelector("x-chart")!.getAttribute("value")).toBe("v");
  });

  it("is kept when the element is not an HTML one", () => {
    document.body.append(document.createElementNS("http://www.w3.org/2000/svg", "x-field"));
    const field = document.body.firstElementChild!;
    field.setAttribute("name", "password");
    field.setAttribute("value", "v");
    expect(snapshot().html).toContain(`value="v"`);
  });
});
