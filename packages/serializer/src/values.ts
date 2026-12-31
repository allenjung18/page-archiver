import { secretFields, type SecretMask } from "./mask.ts";
import { FIELD_TAGS } from "./secret.ts";
import { hidesCustomValue, hidesValue, inSecretSelect } from "./state.ts";

const HOLDS_MARKUP = new Set(["textarea", "selectedcontent"]);
const valueAttribute = (field: Element): string => field.getAttribute("value") ?? "";
const innerMarkup = (field: Element): string => (HOLDS_MARKUP.has(field.localName) ? field.innerHTML : "");
const isClear = (field: Element): boolean => valueAttribute(field) === "" && innerMarkup(field) === "";

function hidesMarkup(el: Element): boolean {
  if (el.localName === "selectedcontent") return inSecretSelect(el);
  if (!FIELD_TAGS.has(el.localName)) return hidesCustomValue(el);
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
