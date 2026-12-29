const SECRET_INPUT_TYPES = new Set(["password", "file"]);
const CHECKABLE_INPUT_TYPES = new Set(["checkbox", "radio"]);
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);
const SECRET_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"]);
const SECRET_NAME = /passw|pwd|cvc|cvv/i;
const OTP_WORD = /(?:^|[^a-z])[ht]?otp(?:code)?s?(?![a-z])/i;

function holdsSecret(input: Element, type: string): boolean {
  if (SECRET_INPUT_TYPES.has(type)) return true;
  const tokens = (input.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (tokens.some((t) => SECRET_AUTOCOMPLETE.has(t) || t.startsWith("cc-"))) return true;
  return namesSecret(input.getAttribute("name")) || namesSecret(input.getAttribute("id"));
}

function namesSecret(name: string | null): boolean {
  const raw = name ?? "";
  if (SECRET_NAME.test(raw)) return true;
  const words = raw.replace(/([a-z])([A-Z])/g, "$1 $2");
  return OTP_WORD.test(words) || OTP_WORD.test(words.replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 "));
}

export function inSecretSelect(el: Element): boolean {
  const select = el.closest("select");
  return select !== null && holdsSecret(select, "");
}

export function freezeFormState(live: Element, clone: Element): void {
  switch (live.localName) {
    case "input": {
      const input = live as HTMLInputElement;
      const type = (input.getAttribute("type") ?? "text").toLowerCase();
      if (CHECKABLE_INPUT_TYPES.has(type)) toggle(clone, "checked", input.checked);
      else if (BUTTON_INPUT_TYPES.has(type)) break;
      else if (holdsSecret(input, type)) clone.removeAttribute("value");
      else clone.setAttribute("value", input.value);
      break;
    }
    case "textarea":
      clone.textContent = holdsSecret(live, "") ? "" : (live as HTMLTextAreaElement).value;
      break;
    case "option":
      toggle(clone, "selected", !inSecretSelect(live) && (live as HTMLOptionElement).selected);
      break;
    case "details":
      toggle(clone, "open", (live as HTMLDetailsElement).open);
      break;
  }
}

function toggle(el: Element, name: string, on: boolean): void {
  if (on) el.setAttribute(name, "");
  else el.removeAttribute(name);
}

export interface ScrollPlan {
  padding: { left: number; top: number };
  target: Element;
}

const MAX_TARGET_CANDIDATES = 4000;

export function planScroll(box: Element): ScrollPlan | null {
  if (box.scrollTop <= 0 && box.scrollLeft <= 0) return null;
  const doc = box.ownerDocument;
  if (box === doc.documentElement || box === doc.body) return null;
  const view = doc.defaultView;
  const scrolls = (el: Element) => !!view && /(auto|scroll|hidden)/.test(view.getComputedStyle(el).overflow);
  const origin = box.getBoundingClientRect();
  let best: { el: Element; dx: number; dy: number } | null = null;
  let seen = 0;
  const walk = doc.createTreeWalker(box, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (++seen > MAX_TARGET_CANDIDATES) return NodeFilter.FILTER_REJECT;
      const parent = (node as Element).parentElement;
      if (parent && parent !== box && scrolls(parent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const r = (n as Element).getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const dy = r.top - origin.top - box.clientTop;
    const dx = r.left - origin.left - box.clientLeft;
    if (dy < 0 || dx < 0) continue;
    if (!best || dy < best.dy || (dy === best.dy && dx < best.dx)) best = { el: n as Element, dx, dy };
    if (dy === 0 && dx === 0) break;
  }
  if (!best) return null;
  return { padding: { left: Math.round(best.dx), top: Math.round(best.dy) }, target: best.el };
}
