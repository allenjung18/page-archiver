// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { canvasToImage, CANVAS_ATTRIBUTE, readCanvas } from "./canvas.ts";
import { openShadowRoot } from "./shadow.ts";
import { snapshot } from "./snapshot.ts";
import { freezeFormState, planScroll } from "./state.ts";
import { hideSecretFields, MASK_ATTRIBUTE } from "./mask.ts";
import { ADOPTED_ATTRIBUTE, adoptedStyles, styleElementText } from "./styles.ts";

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  (document as { adoptedStyleSheets: CSSStyleSheet[] }).adoptedStyleSheets = [];
});

function parsed(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("form state", () => {
  it("writes typed values, checks, choices and open details as attributes; never a password", () => {
    document.body.innerHTML = `<form>
      <input id="t" value="old"><input id="p" type="password" value="pw"><input id="c" type="checkbox" checked>
      <input id="r" type="radio"><input id="b" type="submit" value="Send"><textarea id="a">old</textarea>
      <select id="s"><option>one</option><option>two</option></select><details id="d"><summary>x</summary>y</details></form>`;
    const $ = <T extends Element>(id: string) => document.getElementById(id) as unknown as T;
    $<HTMLInputElement>("t").value = "typed";
    $<HTMLInputElement>("c").checked = false;
    $<HTMLInputElement>("r").checked = true;
    $<HTMLTextAreaElement>("a").value = "new <text>";
    $<HTMLSelectElement>("s").selectedIndex = 1;
    $<HTMLDetailsElement>("d").open = true;
    const out = parsed(snapshot().html);
    const o = (id: string) => out.getElementById(id)!;
    expect(o("t").getAttribute("value")).toBe("typed");
    expect(o("p").hasAttribute("value")).toBe(false);
    expect(o("c").hasAttribute("checked")).toBe(false);
    expect(o("r").hasAttribute("checked")).toBe(true);
    expect(o("b").getAttribute("value")).toBe("Send");
    expect(o("a").textContent).toBe("new <text>");
    expect(Array.from(o("s").querySelectorAll("option")).map((x) => x.hasAttribute("selected"))).toEqual([false, true]);
    expect(o("d").hasAttribute("open")).toBe(true);
    expect($<HTMLInputElement>("t").getAttribute("value")).toBe("old");
  });

  it("never writes a password or a file input's value, whatever the case of type", () => {
    document.body.innerHTML = `<input id="u" type="PASSWORD" value="pw"><input id="m" type="Password" value="pw2">
      <input id="f" type="FILE">`;
    (document.getElementById("u") as unknown as HTMLInputElement).value = "typed-secret";
    (document.getElementById("m") as unknown as HTMLInputElement).value = "typed-secret-2";
    const { html } = snapshot();
    const out = parsed(html);
    for (const id of ["u", "m", "f"]) expect(out.getElementById(id)!.hasAttribute("value"), `#${id} value`).toBe(false);
    expect(html).not.toMatch(/pw|typed-secret/);
  });

  it.each([
    ["a password shown as text", `<input id="x" type="text" autocomplete="current-password">`],
    ["a new password shown as text", `<input id="x" type="text" autocomplete="section-a NEW-PASSWORD">`],
    ["a one-time code", `<input id="x" inputmode="numeric" autocomplete="one-time-code">`],
    ["a card number", `<input id="x" autocomplete="cc-number">`],
    ["a card security code", `<input id="x" type="tel" autocomplete="billing cc-csc">`],
    ["a field named like a password", `<input id="x" type="text" name="userPassword">`],
    ["a field named pwd", `<input id="x" name="login_pwd">`],
    ["a field named cvc", `<input id="x" name="card-cvc">`],
    ["a field with a cvv id", `<input id="CVV">`],
    ["a field with an otp id", `<input id="otp-1">`],
  ])("never writes %s", (_what, markup) => {
    document.body.innerHTML = markup.replace("<input ", `<input value="author-secret" `);
    (document.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
    const { html } = snapshot();
    expect(parsed(html).querySelector("input")!.hasAttribute("value")).toBe(false);
    expect(html).not.toMatch(/typed-secret|author-secret/);
  });

  it.each([
    ["a textarea marked as a one-time code", `<textarea autocomplete="one-time-code">author-secret</textarea>`],
    ["a textarea named like a password", `<textarea name="password">author-secret</textarea>`],
    ["a textarea with a card number", `<textarea id="x" autocomplete="cc-number">author-secret</textarea>`],
  ])("never writes %s", (_what, markup) => {
    document.body.innerHTML = markup;
    (document.querySelector("textarea") as unknown as HTMLTextAreaElement).value = "typed-secret";
    const { html } = snapshot();
    expect(parsed(html).querySelector("textarea")!.textContent).toBe("");
    expect(html).not.toMatch(/typed-secret|author-secret/);
  });

  it.each([
    ["a card expiry month", `<select autocomplete="cc-exp-month">`],
    ["a select named cvc", `<select name="card-cvc">`],
  ])("never writes the choice made in %s", (_what, open) => {
    document.body.innerHTML = `${open}<option>01</option><option selected>07</option><optgroup><option>12</option></optgroup></select>`;
    (document.querySelector("select") as unknown as HTMLSelectElement).selectedIndex = 2;
    const out = parsed(snapshot().html);
    expect(Array.from(out.querySelectorAll("option")).map((x) => x.hasAttribute("selected"))).toEqual([false, false, false]);
  });

  it("empties the copy of the chosen option that a customizable select shows, only when the select holds a secret", () => {
    document.body.innerHTML = ["cc-exp-year", "country"]
      .map((ac) => `<select autocomplete="${ac}"><button><selectedcontent><b>kept-or-not</b></selectedcontent></button><option>a</option></select><input class="after">`)
      .join("");
    document.querySelectorAll("input").forEach((x) => ((x as unknown as HTMLInputElement).value = "typed"));
    const out = parsed(snapshot().html);
    expect(Array.from(out.querySelectorAll("selectedcontent")).map((x) => x.innerHTML)).toEqual(["", "<b>kept-or-not</b>"]);
    expect(Array.from(out.querySelectorAll("input.after")).map((x) => x.getAttribute("value"))).toEqual(["typed", "typed"]);
  });

  it("writes the choice of an option that has no select around it", () => {
    document.body.innerHTML = `<datalist id="otp"><option id="o" value="a"></option></datalist>`;
    (document.getElementById("o") as unknown as HTMLOptionElement).selected = true;
    expect(parsed(snapshot().html).getElementById("o")!.hasAttribute("selected")).toBe(true);
  });

  it.each([
    ["name", "footprint"],
    ["id", "spotPrice"],
    ["name", "hotProduct"],
    ["name", "screenshotPath"],
    ["name", "notpaid"],
    ["name", "slotp"],
    ["name", "otpional"],
    ["name", "SLOTPosition"],
    ["name", "HOTPrice"],
    ["name", "shipping"],
    ["name", "spin"],
    ["id", "spinCount"],
    ["name", "pinned"],
    ["name", "opinion"],
    ["name", "PINTEREST"],
    ["name", "accNum"],
    ["name", "account-number"],
    ["name", "soccnum"],
    ["name", "cardholder"],
    ["name", "compass"],
    ["name", "security"],
    ["name", "promocode"],
    ["name", "smsoptin"],
    ["name", "loginstop"],
    ["aria-label", "Shipping address"],
    ["placeholder", "Spin count"],
  ])("still writes a field whose %s is %s", (attr, value) => {
    document.body.innerHTML = `<input ${attr}="${value}">`;
    (document.querySelector("input") as unknown as HTMLInputElement).value = "typed";
    expect(parsed(snapshot().html).querySelector("input")!.getAttribute("value")).toBe("typed");
  });

  it.each([
    "otp",
    "login_otp",
    "loginOTP",
    "otpCode",
    "otpcode",
    "OTPCode",
    "totp",
    "hotp",
    "otp[0]",
    "otp1",
    "user.otp",
    "step2OTP",
    "OTPInput",
    "OTPId",
    "userOTPValue",
    "TOTPSecret",
    "MFAOtp",
    "otps",
    "inputOTPs",
    "OTPsInput",
    "OTPUser",
    "OTPIssuer",
    "loginOTPUsername",
    "OTPcode",
    "loginOTPcode",
    "passWord",
    "userPassWord",
    "PassWd",
    "pWd",
    "cvV",
    "cVc",
    "cardnumber",
    "card-number",
    "cardNumber",
    "card_number",
    "CARDNUM",
    "billing.cardNumber",
    "ccnum",
    "cc-num",
    "ccNumber",
    "cc_number",
    "pin",
    "PIN",
    "userPin",
    "card-pin",
    "pin1",
    "pins",
    "PINCode",
    "passcode",
    "passCode",
    "pass-code",
    "securitycode",
    "securityCode",
    "security_code",
    "smsotp",
    "MFAOTP",
    "loginOTPSMSCode",
    "emailotp",
    "loginotp",
    "otpsms",
    "smsOtpCode",
  ])(
    "never writes a field named %s",
    (name) => {
      document.body.innerHTML = `<input name="${name}">`;
      (document.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
      expect(parsed(snapshot().html).querySelector("input")!.hasAttribute("value")).toBe(false);
    },
  );

  it.each([
    ["a label that points at it", `<label for="x">Security code</label><input id="x">`],
    ["a label around it", `<label>Card number <input></label>`],
    ["a label around it, in capitals", `<label><span>PIN</span><input></label>`],
    ["an aria-label", `<input aria-label="Passcode">`],
    ["a placeholder", `<input placeholder="Enter the OTP we sent">`],
    ["the element aria-labelledby names", `<span id="a">Your</span><span id="b">password</span><input aria-labelledby="a b">`],
    ["two elements aria-labelledby names together", `<span id="a">Security</span><span id="b">code</span><input aria-labelledby="a b">`],
    ["two elements that are one word each", `<span id="a">Card</span><span id="b">pin</span><input aria-labelledby="a b">`],
    ["one of two labels", `<label for="x">Step 2</label><label for="x">CVC</label><input id="x">`],
    ["a label split over two elements", `<label><span>PIN</span><span>code</span><input></label>`],
  ])("never writes a field labelled by %s", (_what, markup) => {
    document.body.innerHTML = markup;
    (document.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
    const { html } = snapshot();
    expect(parsed(html).querySelector("input")!.hasAttribute("value")).toBe(false);
    expect(html).not.toContain("typed-secret");
  });

  it("never writes a textarea or a select's choice under a secret label", () => {
    document.body.innerHTML = `<label>Passcode <textarea></textarea></label>
      <label for="s">PIN</label><select id="s"><option>1</option><option>2</option></select>`;
    (document.querySelector("textarea") as unknown as HTMLTextAreaElement).value = "typed-secret";
    (document.querySelector("select") as unknown as HTMLSelectElement).selectedIndex = 1;
    const out = parsed(snapshot().html);
    expect(out.querySelector("textarea")!.textContent).toBe("");
    expect(Array.from(out.querySelectorAll("option")).map((x) => x.hasAttribute("selected"))).toEqual([false, false]);
  });

  it("still writes a field whose label is an ordinary word, or belongs to another field", () => {
    document.body.innerHTML = `<label for="a">Shipping address</label><input id="a">
      <label>Spin <input id="b"></label><label for="gone">Password</label><input id="c">
      <span id="pw">Password</span><input id="d" aria-labelledby="missing">
      <label>Colour <select><option>PIN</option></select><input id="e"></label>
      <label>Notes <textarea>ask for the password</textarea><button>Reset passcode</button><input id="f"></label>
      <span id="tint">Tint <select><option>PIN</option></select></span><input id="g" aria-labelledby="tint">
      <label>Theme <style>.pin { color: red }</style><script type="text/plain">passcode</script><input id="h"></label>
      <span id="">Password</span><input id="i" aria-labelledby=" tint ">
      <span id="code">Code</span><span id="pass">Boarding pass</span><input id="j" aria-labelledby="code pass">`;
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    for (const id of ids) (document.getElementById(id) as unknown as HTMLInputElement).value = `typed-${id}`;
    const out = parsed(snapshot().html);
    expect(ids.map((id) => out.getElementById(id)!.getAttribute("value"))).toEqual(ids.map((id) => `typed-${id}`));
  });

  it("finds the labelling element on a page that names an image getElementById", () => {
    document.body.innerHTML = `<span id="a">Password</span><input aria-labelledby="a">`;
    (document.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
    Object.defineProperty(document, "getElementById", { value: document.createElement("img"), configurable: true });
    try {
      expect(snapshot().html).not.toContain("typed-secret");
    } finally {
      delete (document as { getElementById?: unknown }).getElementById;
    }
  });

  it("finds the labelling element of a field in a shadow tree", () => {
    document.body.innerHTML = `<span id="a">Name</span><div id="host"></div>`;
    const shadow = document.getElementById("host")!.attachShadow({ mode: "open" });
    shadow.innerHTML = `<span id="a">Password</span><input aria-labelledby="a">`;
    (shadow.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
    expect(snapshot().html).not.toContain("typed-secret");
  });

  describe.each(["the page", "a shadow tree"])("on a page that replaces how elements of %s are looked up", (where) => {
    const labelled = (text: string) => {
      document.body.innerHTML = `<div id="host"></div>`;
      const host = document.getElementById("host")!;
      const root = where === "the page" ? document : host.attachShadow({ mode: "open" });
      const label = document.createElement("span");
      label.id = "a";
      label.textContent = text;
      const field = document.createElement("input");
      field.setAttribute("aria-labelledby", "a");
      (field as unknown as HTMLInputElement).value = "typed-secret";
      (root === document ? host : root).append(label, field);
      const front = Object.getPrototypeOf(root) as object;
      let own = front;
      while (!Object.hasOwn(own, "getElementById")) own = Object.getPrototypeOf(own) as object;
      expect(own).not.toBe(front);
      return { front, own, base: Object.prototype, label, field };
    };
    const stray = document.createElement("span");
    stray.id = "a";
    const nothing = () => null;
    const throws = () => {
      throw new Error("page lookup");
    };
    const replace = (on: object, name: string, value: unknown) => {
      const was = Object.getOwnPropertyDescriptor(on, name);
      Object.defineProperty(on, name, { value, configurable: true, writable: true });
      onTestFinished(() => void (was ? Object.defineProperty(on, name, was) : Reflect.deleteProperty(on, name)));
    };
    type Replaced = ["front" | "own" | "base", "getElementById" | "querySelector", unknown][];

    it.each<[string, Replaced]>([
      ["getElementById in front of the browser's", [["front", "getElementById", nothing], ["own", "querySelector", nothing]]],
      ["the browser's getElementById", [["own", "getElementById", nothing], ["front", "querySelector", nothing]]],
      ["both, behind the browser's", [["base", "getElementById", nothing], ["base", "querySelector", nothing]]],
      ["getElementById with one that throws", [["own", "getElementById", throws]]],
      ["getElementById with one that answers with no element", [["own", "getElementById", () => ({})]]],
      ["getElementById with one that answers with another element", [["own", "getElementById", () => document.head]]],
      ["getElementById with one that answers from another tree", [["own", "getElementById", () => stray]]],
      ["getElementById with one that answers with a made-up element", [["own", "getElementById", () => ({ getAttribute: () => "a", getRootNode: () => document.querySelector("#host")?.shadowRoot ?? document, childNodes: [] })]]],
      ["querySelector with one that throws", [["own", "querySelector", throws]]],
    ])("withholds and masks a field its label marks as secret: %s", (_what, replaced) => {
      const protos = labelled("Password");
      for (const [at, name, value] of replaced) replace(protos[at], name, value);
      expect(snapshot().html).not.toContain("typed-secret");
      const mask = hideSecretFields();
      mask.show();
      expect(mask.count).toBe(1);
    });

    it("still writes an ordinary field when querySelector throws and the label is missing", () => {
      const { own, label } = labelled("City");
      replace(own, "querySelector", throws);
      expect(snapshot().html).toContain("typed-secret");
      label.remove();
      expect(snapshot().html).toContain("typed-secret");
    });

    it.each(["getAttribute", "getRootNode"] as const)("withholds a field its label marks as secret when its own %s is bound to it", (name) => {
      const { own, field } = labelled("Password");
      Object.assign(field, { [name]: field[name].bind(field) });
      replace(own, "getElementById", () => stray);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it("withholds a field its label marks as secret when its own getRootNode answers with another node", () => {
      const { field } = labelled("Password");
      field.getRootNode = () => document.createElement("i");
      expect(snapshot().html).not.toContain("typed-secret");
    });

    const prototypes = (node: object | null): object[] => (node ? [node, ...prototypes(Object.getPrototypeOf(node) as object | null)] : []);
    it.each(
      prototypes(document).slice(-2).flatMap((base) =>
        ([["childNodes", []], ["nodeType", "input"], ["getAttribute", () => null], ["getRootNode", () => null]] as const).map(
          ([name, value]) => [name, base.constructor.name, base, value] as const,
        ),
      ),
    )("withholds a field its label marks as secret when the page adds %s to %s", (name, _owner, base, value) => {
      labelled("Password");
      replace(base, name, value);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it.each<[keyof Element, unknown]>([
      ["childNodes", []],
      ["nodeType", "input"],
      ["getAttribute", () => null],
      ["getRootNode", () => document.createElement("i")],
    ])("withholds a field its label marks as secret when the page puts a prototype with %s above the browser's", (name, value) => {
      labelled("Password");
      const node = prototypes(document).find((p) => Object.hasOwn(p, "ELEMENT_NODE"))!;
      const above = Object.getPrototypeOf(node) as object;
      Object.setPrototypeOf(node, Object.create(above, { [name]: { value } }) as object);
      onTestFinished(() => void Object.setPrototypeOf(node, above));
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it.each(["the label's own class", "EventTarget", "Object"])("withholds a field its label marks as secret when %s has both ELEMENT_NODE and childNodes", (owner) => {
      const { label } = labelled("Password");
      const bases = prototypes(document).slice(-2);
      let on = owner === "EventTarget" ? bases[0]! : bases[1]!;
      if (owner === "the label's own class") {
        on = Object.create(Object.getPrototypeOf(label) as object) as object;
        Object.setPrototypeOf(label, on);
      }
      replace(on, "ELEMENT_NODE", 1);
      replace(on, "childNodes", []);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it.each<[string, unknown]>([
      ["filter", () => []],
      ["at", () => undefined],
    ])("withholds a field its label marks as secret when the page replaces Array.prototype.%s", (name, value) => {
      const { field } = labelled("Password");
      const clone = document.createElement("input");
      replace(Array.prototype, name, value);
      freezeFormState(field, clone);
      expect(clone.hasAttribute("value")).toBe(false);
    });

    it("withholds a field its label marks as secret when its own class has a getAttribute that hides aria-labelledby", () => {
      const { field } = labelled("Password");
      const own = Object.create(Object.getPrototypeOf(field) as object, {
        getAttribute: { value: (name: string) => (name === "aria-labelledby" ? null : Element.prototype.getAttribute.call(field, name)) },
      }) as object;
      Object.setPrototypeOf(field, own);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it("withholds a field when only its own class's getAttribute names a secret label", () => {
      const { field } = labelled("Password");
      field.removeAttribute("aria-labelledby");
      const own = Object.create(Object.getPrototypeOf(field) as object, {
        getAttribute: { value: (name: string) => (name === "aria-labelledby" ? "a" : Element.prototype.getAttribute.call(field, name)) },
      }) as object;
      Object.setPrototypeOf(field, own);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it("still writes a field with no aria-labelledby when an element has the id null", () => {
      const { label, field } = labelled("Password");
      label.id = "null";
      field.removeAttribute("aria-labelledby");
      expect(snapshot().html).toContain("typed-secret");
    });

    it("withholds a field its label marks as secret when the page adds a getAttribute that hides aria-labelledby to Node.prototype", () => {
      labelled("Password");
      const node = prototypes(document).find((p) => Object.hasOwn(p, "ELEMENT_NODE"))!;
      replace(node, "getAttribute", function (this: Element, name: string) {
        return name === "aria-labelledby" ? null : Element.prototype.getAttribute.call(this, name);
      });
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it.each([["childNodes", []], ["nodeType", "input"]])("withholds a field when an element in its label has its own %s", (name, value) => {
      const { label } = labelled("");
      const tag = `x-${crypto.randomUUID()}`;
      customElements.define(tag, class extends HTMLElement {});
      const part = document.createElement(tag);
      Object.defineProperty(Object.getPrototypeOf(part), name, { get: () => value });
      part.textContent = "Password";
      label.append(part);
      expect(snapshot().html).not.toContain("typed-secret");
    });

    it("withholds a field its label marks as secret on a page with its own Node and Element", () => {
      labelled("Password");
      const clone = document.createElement("input");
      vi.stubGlobal("Node", class {});
      vi.stubGlobal("Element", class {});
      onTestFinished(() => void vi.unstubAllGlobals());
      const root = where === "the page" ? document : document.querySelector("#host")!.shadowRoot!;
      freezeFormState(root.querySelector("input")!, clone);
      expect(clone.hasAttribute("value")).toBe(false);
    });

    it("writes nothing when every lookup fails", () => {
      const { own } = labelled("Password");
      replace(own, "getElementById", throws);
      replace(own, "querySelector", throws);
      expect(() => snapshot()).toThrow("page lookup");
    });
  });

  it("captures a page with an input or a textarea that is not an HTML one", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const name of ["input", "textarea"]) svg.appendChild(document.createElementNS("http://www.w3.org/2000/svg", name)).textContent = "kept";
    document.body.append(svg);
    expect(snapshot().html).toContain("<svg><input><textarea>kept</textarea></svg>");
    expect(hideSecretFields().count).toBe(0);
  });

  it.each([
    "4111111111111111",
    "4111 1111 1111 1111",
    "4111-1111-1111-1111",
    " 4111 1111 1111 1111 ",
    "4222222222222",
    "378282246310005",
    "5555555555554444",
    "4111111111111111110",
  ])("never writes a typed card number, %s, whatever the field is called", (number) => {
    document.body.innerHTML = `<input name="reference" value="${number}"><input type="hidden" name="copy"><textarea name="note">${number}</textarea>`;
    const [shown, hidden] = Array.from(document.querySelectorAll("input")) as unknown as HTMLInputElement[];
    shown!.value = number;
    hidden!.value = number;
    (document.querySelector("textarea") as unknown as HTMLTextAreaElement).value = number;
    const { html } = snapshot();
    const out = parsed(html);
    expect(Array.from(out.querySelectorAll("input")).map((x) => x.hasAttribute("value"))).toEqual([false, false]);
    expect(out.querySelector("textarea")!.textContent).toBe("");
    expect(html).not.toContain(number.trim());
  });

  it.each([
    ["one digit off a card number", "4111111111111112"],
    ["12 digits that pass the check", "411111111117"],
    ["20 digits that pass the check", "41111111111111111115"],
    ["a card number inside a sentence", "pay with 4111111111111111"],
    ["digits split by dots", "4111.1111.1111.1111"],
    ["a phone number", "+1 (415) 555-0100"],
    ["no digits at all", "  -  - "],
  ])("still writes %s", (_what, value) => {
    document.body.innerHTML = `<input name="reference"><textarea name="note"></textarea>`;
    (document.querySelector("input") as unknown as HTMLInputElement).value = value;
    (document.querySelector("textarea") as unknown as HTMLTextAreaElement).value = value;
    const out = parsed(snapshot().html);
    expect(out.querySelector("input")!.getAttribute("value")).toBe(value);
    expect(out.querySelector("textarea")!.textContent).toBe(value);
  });

  it("still writes fields that only look close to a secret one, and a button's label", () => {
    document.body.innerHTML = `<input id="a" autocomplete="username"><input id="b" autocomplete="postal-code" name="zip">
      <input id="c" name="account"><input id="otp-send" type="submit" value="Send code">
      <input id="pwd-keep" type="checkbox" value="v">`;
    const $ = (id: string) => document.getElementById(id) as unknown as HTMLInputElement;
    for (const id of ["a", "b", "c"]) $(id).value = `typed-${id}`;
    $("pwd-keep").checked = true;
    const out = parsed(snapshot().html);
    expect(["a", "b", "c"].map((id) => out.getElementById(id)!.getAttribute("value"))).toEqual(["typed-a", "typed-b", "typed-c"]);
    expect(out.getElementById("otp-send")!.getAttribute("value")).toBe("Send code");
    expect(out.getElementById("pwd-keep")!.hasAttribute("checked")).toBe(true);
    expect(out.getElementById("pwd-keep")!.getAttribute("value")).toBe("v");
  });

  it("leaves elements that are not form controls alone", () => {
    const live = document.createElement("div");
    const clone = live.cloneNode() as Element;
    freezeFormState(live, clone);
    expect(clone.attributes.length).toBe(0);
  });
});

describe("canvas", () => {
  it("reads a bitmap, reports a tainted canvas, and skips an empty one", () => {
    const c = document.createElement("canvas");
    c.width = 4;
    c.height = 4;
    c.toDataURL = () => "data:image/png;base64,AAAA";
    expect(readCanvas(c)).toEqual({ kind: "image", dataUrl: "data:image/png;base64,AAAA" });
    c.toDataURL = () => {
      throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    };
    expect(readCanvas(c)).toEqual({ kind: "tainted" });
    c.width = 0;
    expect(readCanvas(c)).toEqual({ kind: "empty" });
  });

  it("tells a cleared WebGL canvas (blank, no 2D context) from a blank 2D one", () => {
    const BLANK = "data:image/png;base64,BLANK";
    const proto = HTMLCanvasElement.prototype;
    const original = proto.toDataURL;
    proto.toDataURL = () => BLANK;
    try {
      const c = document.createElement("canvas");
      c.width = 300;
      c.height = 150;
      c.getContext = (() => ({})) as unknown as HTMLCanvasElement["getContext"];
      expect(readCanvas(c)).toEqual({ kind: "empty" });
      c.getContext = (() => null) as unknown as HTMLCanvasElement["getContext"];
      expect(readCanvas(c)).toEqual({ kind: "cleared" });
      c.toDataURL = () => "data:image/png;base64,DRAWN";
      expect(readCanvas(c)).toEqual({ kind: "image", dataUrl: "data:image/png;base64,DRAWN" });
    } finally {
      proto.toDataURL = original;
    }
  });

  it("swaps the clone for an <img> keeping its attributes, and warns for a tainted one", () => {
    document.body.innerHTML = `<canvas id="ok" class="k" width="10" height="5">fallback</canvas><canvas id="bad" width="3" height="3"></canvas>`;
    (document.getElementById("ok") as HTMLCanvasElement).toDataURL = () => "data:image/png;base64,QUJD";
    (document.getElementById("bad") as HTMLCanvasElement).toDataURL = () => {
      throw new DOMException("tainted", "SecurityError");
    };
    const snap = snapshot();
    const out = parsed(snap.html);
    const img = out.getElementById("ok")!;
    expect(img.localName).toBe("img");
    expect(img.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect([img.getAttribute("class"), img.getAttribute("width"), img.getAttribute("height")]).toEqual(["k", "10", "5"]);
    expect(img.hasAttribute(CANVAS_ATTRIBUTE)).toBe(true);
    expect(out.getElementById("bad")!.localName).toBe("canvas");
    expect(snap.warnings).toEqual(["canvas #bad is tainted by a cross-origin image and cannot be read; it is empty in the archive"]);
  });

  it("warns for a WebGL canvas that reads back cleared", () => {
    document.body.innerHTML = `<canvas class="chart big" width="300" height="150"></canvas>`;
    const proto = HTMLCanvasElement.prototype;
    const original = proto.toDataURL;
    proto.toDataURL = () => "data:image/png;base64,BLANK";
    try {
      const c = document.querySelector("canvas") as HTMLCanvasElement;
      c.getContext = (() => null) as unknown as HTMLCanvasElement["getContext"];
      const snap = snapshot();
      expect(parsed(snap.html).querySelector("canvas")).not.toBeNull();
      expect(snap.warnings).toEqual([
        "canvas canvas.chart.big is a WebGL canvas that reads back cleared (no preserveDrawingBuffer); it is empty in the archive",
      ]);
    } finally {
      proto.toDataURL = original;
    }
  });

  it("in the reader's own tab, takes no context on a blank canvas and says what may be missing", () => {
    document.body.innerHTML = `<canvas id="map" width="300" height="150"></canvas>`;
    const proto = HTMLCanvasElement.prototype;
    const original = proto.toDataURL;
    proto.toDataURL = () => "data:image/png;base64,BLANK";
    try {
      const asked: string[] = [];
      (document.querySelector("canvas") as HTMLCanvasElement).getContext = ((kind: string) => (asked.push(kind), null)) as unknown as HTMLCanvasElement["getContext"];
      expect(snapshot({ liveTab: true }).warnings).toEqual(["canvas #map reads back blank; if it shows a WebGL drawing, that is missing from the archive"]);
      expect(asked).toEqual([]);
    } finally {
      proto.toDataURL = original;
    }
  });

  it("keeps an alt the canvas carried", () => {
    const c = document.createElement("canvas");
    c.setAttribute("alt", "chart");
    document.body.append(c);
    expect(canvasToImage(c, "data:image/png;base64,AA").getAttribute("alt")).toBe("chart");
  });
});

describe("a page whose element names stand in for the document's properties", () => {
  it("takes the page's address from location, which a script of the page cannot replace", () => {
    const proto = Object.getPrototypeOf(document);
    Object.defineProperty(proto, "URL", { value: "http://127.0.0.1/", configurable: true });
    onTestFinished(() => void delete proto.URL);
    expect(snapshot().url).toBe(location.href);
  });

  it.each(["documentElement", "implementation", "createTreeWalker", "adoptedStyleSheets", "doctype", "baseURI", "title", "fonts", "body", "defaultView", "createElement"] as const)("reads the document's own %s", (name) => {
    const type = document.implementation.createDocumentType("html", "", "");
    const scrolled = name === "body" ? document.body : document.documentElement;
    onTestFinished(() => {
      delete (document as unknown as Record<string, unknown>)[name];
      delete Object.getPrototypeOf(document).fonts;
      delete (scrolled as { scrollTop?: number }).scrollTop;
      if (type.parentNode) document.removeChild(type);
    });
    document.insertBefore(type, document.documentElement);
    document.head.innerHTML = "<title>Tide Tables</title>";
    document.body.innerHTML = `<div id="box"><div id="inner" style="overflow: auto"><p id="nested"></p></div><p id="target">kept</p></div><canvas width="2" height="2"></canvas>`;
    document.querySelector("canvas")!.toDataURL = () => "data:image/png;base64,QUJD";
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("p { color: red; }");
    document.adoptedStyleSheets = [sheet];
    placed("box", { left: 0, top: 0, scrollTop: 40 });
    placed("inner", { left: 0, top: 9 });
    placed("target", { left: 0, top: 5 });
    Object.defineProperty(scrolled, "scrollTop", { value: 40, configurable: true });
    Object.defineProperty(Object.getPrototypeOf(document), "fonts", { value: [{ family: "Tide Serif" }], configurable: true });
    const plain = snapshot();
    expect(plain.title).toBe("Tide Tables");
    expect(plain.fonts).toMatchObject([{ family: "Tide Serif" }]);
    expect(plain.html).toMatch(/^<!DOCTYPE html>[^]*scroll-padding-top:5px[^]*scroll-initial-target[^]*color: red/);
    Object.defineProperty(document, name, { value: document.createElement("img"), configurable: true });
    expect(snapshot()).toEqual(plain);
  });
});

const places = new WeakMap<Element, DOMRect>();

function placed(id: string, at: { left: number; top: number; scrollTop?: number }): Element {
  const el = document.getElementById(id)!;
  places.set(el, new DOMRect(at.left, at.top, 10, 10));
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return places.get(this) ?? new DOMRect();
  });
  onTestFinished(() => spy.mockRestore());
  if (at.scrollTop) Object.defineProperty(el, "scrollTop", { value: at.scrollTop });
  return el;
}

describe("scroll position", () => {
  it("aims at the content nearest the top left of a scrolled box, never inside a box that scrolls by itself", () => {
    document.body.innerHTML = `<div id="box"><p id="above"></p><div id="inner" style="overflow: auto"><p id="nested"></p></div><p id="near"></p></div>`;
    const box = placed("box", { left: 0, top: 100, scrollTop: 40 });
    placed("above", { left: 0, top: 60 });
    placed("inner", { left: 0, top: 130 });
    placed("nested", { left: 0, top: 100 });
    const near = placed("near", { left: 4, top: 110 });
    expect(planScroll(box)).toEqual({ padding: { left: 4, top: 10 }, target: near });
  });

  const right = "direction: rtl";
  it.each([
    ["scrolled left from its right edge", "", { scrollLeft: -40 }, { top: 10, right: 6 }],
    ["written right to left, scrolled down", right, { scrollTop: 40 }, { top: 10, right: 6 }],
    ["a reversed row", "display: flex; flex-direction: row-reverse", { scrollTop: 40 }, { top: 10, right: 6 }],
    ["a reversed row, right to left", `${right}; display: flex; flex-direction: row-reverse`, { scrollTop: 40 }, { top: 10, left: 4 }],
    ["a reversed column", "display: flex; flex-direction: column-reverse", { scrollLeft: 40 }, { bottom: 80, left: 4 }],
    ["columns from the right", "writing-mode: vertical-rl", { scrollTop: 40 }, { top: 10, right: 6 }],
    ["columns from the right, bottom to top", `writing-mode: vertical-rl; ${right}`, { scrollLeft: -40 }, { bottom: 80, right: 6 }],
    ["columns from the left, bottom to top", "writing-mode: sideways-lr", { scrollLeft: 40 }, { bottom: 80, left: 4 }],
    ["scrolled up from its bottom edge", "", { scrollTop: -40 }, { bottom: 80, left: 4 }],
  ])("measures from the edge its content starts at: a box %s", (_what, style, scrolled, padding) => {
    document.body.innerHTML = `<div id="box" style="${style}"><p id="target"></p></div>`;
    const box = placed("box", { left: 0, top: 100 });
    for (const [name, value] of Object.entries(scrolled)) Object.defineProperty(box, name, { value });
    const sizes = [vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(20), vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100)];
    onTestFinished(() => sizes.forEach((size) => size.mockRestore()));
    const target = placed("target", { left: 4, top: 110 });
    expect(planScroll(box)).toEqual({ padding, target });
  });

  it.each(["ownerDocument", "getBoundingClientRect", "clientTop", "clientLeft", "parentElement"])("reads an element's own %s when a field has that name", (name) => {
    document.body.innerHTML = `<div id="box"><p id="target"></p></div><textarea id="field" style="overflow: auto"></textarea>`;
    const box = placed("box", { left: 0, top: 100, scrollTop: 40 });
    const target = placed("target", { left: 4, top: 110 });
    for (const el of [box, target]) Object.defineProperty(el, name, { value: document.getElementById("field") });
    expect(planScroll(box)).toEqual({ padding: { left: 4, top: 10 }, target });
  });

  it.each([
    ["a box at its start", () => document.getElementById("box")!],
    ["the root element", () => document.documentElement],
    ["the body", () => document.body],
  ])("has no plan for %s", (what, pick) => {
    document.body.innerHTML = `<div id="box"><p id="target"></p></div>`;
    placed("target", { left: 0, top: 5 });
    const el = pick();
    if (what !== "a box at its start") Object.defineProperty(el, "scrollTop", { value: 40, configurable: true });
    try {
      expect(planScroll(el)).toBeNull();
    } finally {
      delete (el as { scrollTop?: number }).scrollTop;
    }
  });
});

describe("doctype", () => {
  it.each([
    ["-//W3C//DTD XHTML 1.0 Strict//EN", "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd", ` PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"`],
    ["-//W3C//DTD HTML 4.01//EN", "", ` PUBLIC "-//W3C//DTD HTML 4.01//EN"`],
    ["", "about:legacy-compat", ` SYSTEM "about:legacy-compat"`],
    ["", "", ""],
  ])("keeps the ids %j and %j", (publicId, systemId, written) => {
    const type = document.implementation.createDocumentType("html", publicId, systemId);
    document.insertBefore(type, document.documentElement);
    try {
      expect(snapshot().html.split("\n")[0]).toBe(`<!DOCTYPE html${written}>`);
    } finally {
      document.removeChild(type);
    }
  });
});

describe("styles", () => {
  it("keeps the author's text when the CSSOM matches it, and writes the CSSOM when script changed it", () => {
    document.head.innerHTML = `<style id="same">p { color: red; }</style><style id="grown">p { color: red; }</style><style id="empty"></style>`;
    const style = (id: string) => document.getElementById(id) as HTMLStyleElement;
    style("grown").sheet!.insertRule("em { color: blue; }", 1);
    style("empty").sheet!.insertRule("b { color: green; }", 0);
    expect(styleElementText(style("same"))).toBeNull();
    expect(styleElementText(style("grown"))).toMatch(/p \{ color: red; \}\nem \{ color: blue; \}/);
    expect(styleElementText(style("empty"))).toMatch(/^b \{ color: green; \}$/);
    const out = parsed(snapshot().html);
    expect(out.getElementById("empty")!.textContent).toMatch(/color: green/);
  });

  it("switches off a disabled stylesheet link in the archive and leaves an enabled one on", () => {
    document.head.innerHTML = `<link id="off" rel="stylesheet" href="/off.css"><link id="on" rel="stylesheet" href="/on.css">
      <link id="icon" rel="icon" href="/i.png">`;
    const sheet = (id: string, disabled: boolean) => Object.defineProperty(document.getElementById(id)!, "sheet", { value: { disabled } });
    sheet("off", true);
    sheet("on", false);
    sheet("icon", true);
    document.head.insertAdjacentHTML("beforeend", `<link id="attribute" rel="stylesheet" href="/none.css" disabled>`);
    const out = parsed(snapshot().html);
    expect(["off", "on", "icon", "attribute"].map((id) => out.getElementById(id)!.getAttribute("media"))).toEqual(["not all", null, null, "not all"]);
  });

  it.each(["http://www.w3.org/2000/svg", "http://www.w3.org/1998/Math/MathML"])("saves a page with a <link> in the namespace %s", (namespace) => {
    const link = document.createElementNS(namespace, "link");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", "/a.css");
    Object.defineProperty(link, "relList", { value: undefined });
    document.body.append(link);
    expect(snapshot()).toMatchObject({ html: expect.stringContaining(`href="/a.css"`), manifest: [] });
  });

  it("writes adopted sheets as <style> elements, a disabled one as media=not all", () => {
    const a = new CSSStyleSheet();
    a.replaceSync("h1 { color: purple; }");
    const b = new CSSStyleSheet();
    b.replaceSync("h2 { color: teal; }");
    b.disabled = true;
    const styles = adoptedStyles([a, b], document);
    expect(styles.map((s) => [s.hasAttribute(ADOPTED_ATTRIBUTE), s.getAttribute("media"), s.textContent])).toEqual([
      [true, null, "h1 { color: purple; }"],
      [true, "not all", "h2 { color: teal; }"],
    ]);
  });
});

describe("shadow DOM", () => {
  it("writes an open shadow root as a declarative template inside its host, frozen like the page", () => {
    document.body.innerHTML = `<my-card id="h"><span slot="t">light</span></my-card>`;
    const root = document.getElementById("h")!.attachShadow({ mode: "open", delegatesFocus: true });
    Object.defineProperty(root, "delegatesFocus", { value: true });
    root.innerHTML = `<style>b { color: red; }</style><b>shadow</b><slot name="t"></slot><input id="in">`;
    (root.getElementById("in") as HTMLInputElement).value = "typed in shadow";
    const html = snapshot().html;
    const tpl = html.slice(html.indexOf("<my-card"), html.indexOf("</my-card>"));
    expect(tpl).toMatch(/^<my-card id="h"><template shadowrootmode="open" shadowrootdelegatesfocus(="")?>/);
    expect(tpl).toContain("<b>shadow</b>");
    expect(tpl).toContain(`value="typed in shadow"`);
    expect(tpl).toContain(`<span slot="t">light</span>`);
  });

  it("skips a closed shadow root", () => {
    document.body.innerHTML = `<x-closed id="h">light</x-closed>`;
    document.getElementById("h")!.attachShadow({ mode: "closed" }).innerHTML = "<b>hidden</b>";
    expect(snapshot().html).not.toContain("<template");
  });
});

describe("a form with a field named shadowRoot", () => {
  it("has no shadow root", () => {
    const form = document.createElement("form");
    Object.defineProperty(form, "shadowRoot", { value: document.createElement("input") });
    expect(openShadowRoot(form)).toBeNull();
  });
});

describe("hiding secret fields for a picture of the page", () => {
  const marked = () => Array.from(document.querySelectorAll(`[${MASK_ATTRIBUTE}]`), (el) => el.id);

  it("marks the fields whose value is withheld, and takes the mark off again", () => {
    document.body.innerHTML = `<input id="a" name="pin"><input id="b" name="city"><input id="c"><textarea id="d" name="passcode"></textarea>
      <select id="e" autocomplete="cc-exp-month"><option>07</option></select><input id="f" type="checkbox" name="pin">
      <input id="g" type="submit" name="pin" value="Send"><textarea id="h"></textarea><textarea id="i"></textarea><input id="j" type="file">
      <textarea id="k" name="pin" type="file" style="color:red"></textarea><select id="l" name="pin" type="file"><option>07</option></select>`;
    (document.getElementById("h") as unknown as HTMLTextAreaElement).value = "4111-1111-1111-1111";
    (document.getElementById("i") as unknown as HTMLTextAreaElement).value = "4111-1111-1111-1112";
    (document.getElementById("c") as unknown as HTMLInputElement).value = "4111 1111 1111 1111";
    const before = document.body.innerHTML;
    const mask = hideSecretFields();
    expect(marked()).toEqual(["a", "c", "d", "e", "h", "k", "l"]);
    expect(mask.count).toBe(7);
    mask.show();
    expect(document.body.innerHTML).toBe(before);
  });

  it.each([
    ["added", () => document.body.insertAdjacentHTML("beforeend", `<input name="pin">`)],
    ["drawn again", () => (document.getElementById("a")!.outerHTML = `<input id="a" name="pin">`)],
    ["turned into", () => document.getElementById("b")!.setAttribute("name", "pin")],
  ])("says a secret field %s after the marking is not hidden", (_what, change) => {
    document.body.innerHTML = `<input id="a" name="pin"><input id="b" name="city"><input type="file">`;
    const mask = hideSecretFields();
    change();
    expect(mask.hidden()).toBe(false);
  });

  it("leaves a page with no secret field untouched", () => {
    document.body.innerHTML = `<input name="city" value="typed">`;
    const before = document.documentElement.outerHTML;
    expect(hideSecretFields().count).toBe(0);
    expect(document.documentElement.outerHTML).toBe(before);
  });

  it("finds the fields on a page that names an image querySelectorAll", () => {
    document.body.innerHTML = `<input id="a" name="pin">`;
    Object.defineProperty(document, "querySelectorAll", { value: document.createElement("img"), configurable: true });
    onTestFinished(() => void Reflect.deleteProperty(document, "querySelectorAll"));
    expect(hideSecretFields().count).toBe(1);
  });

  it("undoes what it marked when it fails partway", () => {
    document.body.innerHTML = `<input id="a" name="pin"><input id="b" name="pin" type="date">`;
    const before = document.body.innerHTML;
    const a = document.getElementById("a")!;
    a.removeAttribute = (name: string) => {
      if (name === "style") throw new Error("frozen element");
      Element.prototype.removeAttribute.call(a, name);
    };
    const style = document.getElementById("b")!.style;
    const set = style.setProperty.bind(style);
    style.setProperty = (name: string, ...rest: [string, string?]) => {
      if (name === "content-visibility") throw new Error("frozen element");
      set(name, ...rest);
    };
    expect(() => hideSecretFields()).toThrow("frozen element");
    expect(document.body.innerHTML.replace(/<input id="a"[^>]*>/, "")).toBe(before.replace(/<input id="a"[^>]*>/, ""));
    expect(a.hasAttribute("data-page-archiver-masked")).toBe(false);
  });
});
