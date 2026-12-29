export const ADOPTED_ATTRIBUTE = "data-page-archiver-adopted";

export function cssomText(sheet: CSSStyleSheet): string | null {
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    return null;
  }
  const out: string[] = [];
  for (let i = 0; i < rules.length; i++) out.push(rules[i]!.cssText);
  return out.join("\n");
}

function withoutImports(sheet: CSSStyleSheet): string[] {
  const out: string[] = [];
  for (const rule of Array.from(sheet.cssRules)) {
    const isImport = (typeof CSSImportRule !== "undefined" && rule instanceof CSSImportRule) || /^@import\s/i.test(rule.cssText);
    if (!isImport) out.push(rule.cssText);
  }
  return out;
}

export function styleElementText(style: HTMLStyleElement): string | null {
  const sheet = style.sheet;
  if (!sheet) return null;
  let live: string[];
  try {
    live = withoutImports(sheet);
  } catch {
    return null;
  }
  const text = style.textContent ?? "";
  if (!text.trim()) return live.length ? cssomText(sheet) : null;
  let parsed: string[];
  try {
    const probe = new CSSStyleSheet();
    probe.replaceSync(text);
    parsed = withoutImports(probe);
  } catch {
    return null;
  }
  if (parsed.length === live.length && parsed.every((r, i) => r === live[i])) return null;
  return cssomText(sheet);
}

export function sheetDisabled(el: HTMLStyleElement | HTMLLinkElement): boolean {
  return !!el.sheet?.disabled;
}

export function adoptedStyles(root: Document | ShadowRoot, into: Document): HTMLStyleElement[] {
  const sheets = (root as { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets ?? [];
  const out: HTMLStyleElement[] = [];
  for (const sheet of sheets) {
    const text = cssomText(sheet);
    if (text === null) continue;
    const style = into.createElement("style");
    style.setAttribute(ADOPTED_ATTRIBUTE, "");
    const media = sheet.media?.mediaText;
    if (media) style.setAttribute("media", media);
    if (sheet.disabled) style.setAttribute("media", "not all");
    style.textContent = text;
    out.push(style);
  }
  return out;
}
