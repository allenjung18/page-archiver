const SECRET_INPUT_TYPES = new Set(["password", "file"]);
export const CHECKABLE_INPUT_TYPES = new Set(["checkbox", "radio"]);
export const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);
export const FIELD_TAGS = new Set(["input", "textarea", "select"]);
const SECRET_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"]);
const SECRET_NAME = /passw|pwd|cvc|cvv|pass[\W_]*code|security[\W_]*code|card[\W_]*num/i;
const SECRET_WORD = /(?:^|[^a-z])(?:cc[\W_]*num|pins?(?![a-z])|(?:sms|mfa|email|login)*[ht]?otp(?:code|sms)*s?(?![a-z]))/i;
const UNLABELLING = new Set(["input", "textarea", "select", "button", "script", "style"]);

export interface Markup<N, E extends N> {
  attribute(field: E, name: string): string | null;
  labels(field: E): E[];
  labelledBy(field: E): (string | null)[];
  byId(field: E, id: string): E | null;
  children(node: N): N[];
  text(node: N): string | null;
  tag(node: N): string | null;
  texts?: Map<N, string>;
}

export const isCustomTag = (tag: string): boolean => tag.includes("-");

export function holdsSecretValue<N, E extends N>(markup: Markup<N, E>, field: E, tag: string, value: () => string): boolean {
  const type = tag === "input" || isCustomTag(tag) ? (markup.attribute(field, "type") ?? "").toLowerCase() : "";
  if (CHECKABLE_INPUT_TYPES.has(type) || BUTTON_INPUT_TYPES.has(type)) return false;
  return SECRET_INPUT_TYPES.has(type) || hintsAtSecret(markup, field) || (tag !== "select" && isCardNumber(value()));
}

function hintsAtSecret<N, E extends N>(markup: Markup<N, E>, field: E): boolean {
  const tokens = (markup.attribute(field, "autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (tokens.some((t) => SECRET_AUTOCOMPLETE.has(t) || t.startsWith("cc-"))) return true;
  return namesSecret(markup.attribute(field, "name")) || namesSecret(markup.attribute(field, "id")) || labelTexts(markup, field).some(namesSecret);
}

function namesSecret(name: string | null): boolean {
  const raw = name ?? "";
  if (SECRET_NAME.test(raw)) return true;
  const words = raw.replace(/([a-z])([A-Z])/g, "$1 $2");
  return SECRET_WORD.test(words) || SECRET_WORD.test(words.replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 "));
}

function labelTexts<N, E extends N>(markup: Markup<N, E>, field: E): (string | null)[] {
  const texts = [markup.attribute(field, "aria-label"), markup.attribute(field, "placeholder")];
  for (const label of markup.labels(field)) texts.push(textOutsideFields(markup, label));
  for (const list of markup.labelledBy(field)) {
    const named = [...new Set((list ?? "").split(/\s+/))].map((id) => (id ? markup.byId(field, id) : null));
    texts.push(named.map((el) => (el ? textOutsideFields(markup, el) : "")).join(" "));
  }
  return texts;
}

function textOutsideFields<N, E extends N>(markup: Markup<N, E>, node: N): string {
  const known = markup.texts?.get(node);
  if (known !== undefined) return known;
  let text = "";
  for (const child of markup.children(node)) {
    const tag = markup.tag(child);
    if (tag === null) text += markup.text(child) ?? "";
    else if (!UNLABELLING.has(tag)) text += ` ${textOutsideFields(markup, child)} `;
  }
  markup.texts?.set(node, text);
  return text;
}

function isCardNumber(value: string): boolean {
  const digits = value.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 === 0 ? d : d > 4 ? d * 2 - 9 : d * 2;
  }
  return sum % 10 === 0;
}
