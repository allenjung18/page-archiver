import { secretFields, type SecretMask } from "./mask.ts";
import { hidesValue } from "./state.ts";

function isTextarea(field: Element): field is HTMLTextAreaElement {
  return field.localName === "textarea";
}

function markupValue(field: Element): string {
  return (isTextarea(field) ? field.textContent : field.getAttribute("value")) ?? "";
}

function secretValueFields(doc: Document): Element[] {
  return secretFields(doc, (el) => hidesValue(el) || hidesValue(el, markupValue(el)));
}

function takeOut(field: Element): () => void {
  if (isTextarea(field)) {
    const nodes = Array.from(field.childNodes);
    field.replaceChildren();
    return () => {
      if (!field.hasChildNodes()) field.replaceChildren(...nodes);
    };
  }
  const value = field.getAttribute("value")!;
  field.removeAttribute("value");
  return () => {
    if (!field.hasAttribute("value")) field.setAttribute("value", value);
  };
}

export function clearSecretValues(doc: Document = document): SecretMask {
  const fields = secretValueFields(doc);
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
    for (const field of fields) if (markupValue(field) !== "") undo.push(takeOut(field));
  } catch (err) {
    show();
    throw err;
  }
  return {
    count: undo.length,
    hidden: () => [...fields, ...secretValueFields(doc)].every((field) => markupValue(field) === ""),
    show,
  };
}
