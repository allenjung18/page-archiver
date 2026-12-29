// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { canvasToImage, CANVAS_ATTRIBUTE, readCanvas } from "./canvas.ts";
import { snapshot } from "./snapshot.ts";
import { freezeFormState } from "./state.ts";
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
  ])(
    "never writes a field named %s",
    (name) => {
      document.body.innerHTML = `<input name="${name}">`;
      (document.querySelector("input") as unknown as HTMLInputElement).value = "typed-secret";
      expect(parsed(snapshot().html).querySelector("input")!.hasAttribute("value")).toBe(false);
    },
  );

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

  it("keeps an alt the canvas carried", () => {
    const c = document.createElement("canvas");
    c.setAttribute("alt", "chart");
    document.body.append(c);
    expect(canvasToImage(c, "data:image/png;base64,AA").getAttribute("alt")).toBe("chart");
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
    const out = parsed(snapshot().html);
    expect(["off", "on", "icon"].map((id) => out.getElementById(id)!.getAttribute("media"))).toEqual(["not all", null, null]);
  });

  it("writes adopted sheets as <style> elements, a disabled one as media=not all", () => {
    const a = new CSSStyleSheet();
    a.replaceSync("h1 { color: purple; }");
    const b = new CSSStyleSheet();
    b.replaceSync("h2 { color: teal; }");
    b.disabled = true;
    const styles = adoptedStyles({ adoptedStyleSheets: [a, b] } as unknown as Document, document);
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
