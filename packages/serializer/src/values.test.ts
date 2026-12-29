// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { clearSecretValues } from "./values.ts";

const byId = (id: string) => document.getElementById(id)!;

describe("clearSecretValues", () => {
  beforeEach(() => {
    document.body.innerHTML = `<input id="pin" name="pin" value="1234"><input id="empty" type="password"><input id="city" value="Lisbon"><textarea id="area" name="passcode">secret</textarea>`;
  });

  it("counts only the fields that held a value, and puts back what it took", () => {
    const before = document.body.innerHTML;
    const text = byId("area").firstChild;
    const cleared = clearSecretValues();
    expect(cleared.count).toBe(2);
    expect(cleared.hidden()).toBe(true);
    expect(document.body.innerHTML).not.toMatch(/1234|secret/);
    expect(document.body.innerHTML).toContain("Lisbon");
    cleared.show();
    expect(document.body.innerHTML).toBe(before);
    expect(byId("area").firstChild).toBe(text);
  });

  it.each<[string, boolean, () => void]>([
    ["a value put back in a field", false, () => byId("pin").setAttribute("value", "1234")],
    ["text put back in a textarea", false, () => (byId("area").textContent = "secret")],
    ["a value mirrored into a field that had none", false, () => byId("empty").setAttribute("value", "typed")],
    ["a value put back in a field that no longer looks secret", false, () => (byId("pin").removeAttribute("name"), byId("pin").removeAttribute("id"), document.querySelector("input")!.setAttribute("value", "1234"))],
    ["a new secret field with a value", false, () => document.body.insertAdjacentHTML("beforeend", `<input name="cvc" value="123">`)],
    ["a new secret field with none", true, () => document.body.insertAdjacentHTML("beforeend", `<input name="cvc">`)],
    ["a new ordinary field", true, () => document.body.insertAdjacentHTML("beforeend", `<input name="q" value="x">`)],
  ])("checks the fields again: %s", (_what, clear, change) => {
    const cleared = clearSecretValues();
    change();
    expect(cleared.hidden()).toBe(clear);
  });

  it.each([
    ["a list with a value attribute", `<select name="pin" value="1234"><option>1</option></select>`, "", 1],
    ["a field that shows less than the card number in its markup", `<input value="4111 1111 1111 1111">`, "1111", 1],
    ["a field with less in its markup than the typed card number", `<input value="4111 11">`, "4111 1111 1111 1111", 1],
    ["a file input", `<input type="file" value="1234">`, "", 0],
  ])("takes the value out of the markup: %s", (_what, html, typed, count) => {
    document.body.innerHTML = html;
    (document.body.firstElementChild as unknown as HTMLInputElement).value = typed;
    expect(clearSecretValues().count).toBe(count);
  });

  it("knows a card number by the markup inside an open shadow tree too", () => {
    document.body.innerHTML = "<div></div>";
    const root = document.querySelector("div")!.attachShadow({ mode: "open" });
    root.innerHTML = `<input value="4111 1111 1111 1111">`;
    root.querySelector("input")!.value = "1111";
    clearSecretValues();
    expect(root.innerHTML).toBe("<input>");
  });

  it("leaves a newer value of the page in place", () => {
    const cleared = clearSecretValues();
    byId("pin").setAttribute("value", "new");
    byId("area").textContent = "newer";
    cleared.show();
    expect(byId("pin").getAttribute("value")).toBe("new");
    expect(byId("area").textContent).toBe("newer");
  });

  it("puts back what it took when a field refuses, and goes on past one that refuses it back", () => {
    const refuse = () => {
      throw new Error("refused");
    };
    const before = document.body.innerHTML;
    Object.assign(byId("area"), { replaceChildren: refuse });
    expect(() => clearSecretValues()).toThrow("refused");
    expect(document.body.innerHTML).toBe(before);
    Reflect.deleteProperty(byId("area"), "replaceChildren");
    const cleared = clearSecretValues();
    Object.assign(byId("pin"), { setAttribute: refuse });
    cleared.show();
    expect(byId("area").textContent).toBe("secret");
  });
});
