import { secretFields, type SecretMask } from "./mask.ts";
import { hidesCustomValue, hidesValue } from "./state.ts";

const FIELDS = new Set(["input", "textarea", "select"]);

const valueAttribute = (field: Element): string => field.getAttribute("value") ?? "";
const innerMarkup = (field: Element): string => (field.localName === "textarea" ? field.innerHTML : "");
const isClear = (field: Element): boolean => valueAttribute(field) === "" && innerMarkup(field) === "";

function hidesMarkup(el: Element): boolean {
  if (!FIELDS.has(el.localName)) return hidesCustomValue(el);
  return hidesValue(el) || hidesValue(el, valueAttribute(el)) || (el.localName === "textarea" && hidesValue(el, el.textContent ?? ""));
}

function takeOut(field: Element, undo: (() => void)[]): void {
  const value = valueAttribute(field);
  if (value !== "") {
    undo.push(() => {
      if (valueAttribute(field) === "") field.setAttribute("value", value);
    });
    field.removeAttribute("value");
  }
  if (innerMarkup(field) !== "") {
    const nodes = Array.from(field.childNodes);
    undo.push(() => {
      if (innerMarkup(field) === "") field.replaceChildren(...nodes);
    });
    field.replaceChildren();
  }
}

export function clearSecretValues(doc: Document = document): SecretMask {
  const fields = secretFields(doc, hidesMarkup);
  const filled = fields.filter((field) => !isClear(field));
  const undo: (() => void)[] = [];
  const show = () => {
    for (const back of undo.splice(0)) {
      try {
        back();
      } catch {
        continue;
      }
    }
  };
  try {
    for (const field of filled) takeOut(field, undo);
  } catch (err) {
    show();
    throw err;
  }
  return {
    count: filled.length,
    hidden: () => [...fields, ...secretFields(doc, hidesMarkup)].every(isClear),
    show,
  };
}
