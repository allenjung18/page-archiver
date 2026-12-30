function isCssSpace(c: string | undefined): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

function isNewline(c: string | undefined): boolean {
  return c === "\n" || c === "\r" || c === "\f";
}

function skipSpaceAndComments(text: string, i: number): number {
  for (;;) {
    while (isCssSpace(text[i])) i++;
    if (text[i] === "/" && text[i + 1] === "*") i = commentEnd(text, i);
    else return i;
  }
}

function escapeAt(text: string, k: number): { value: string; end: number } {
  if (k + 1 >= text.length) return { value: "\uFFFD", end: k + 1 };
  const hex = /^[0-9a-f]{1,6}/i.exec(text.slice(k + 1, k + 7));
  if (hex) {
    const cp = parseInt(hex[0], 16);
    let end = k + 1 + hex[0].length;
    if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
    else if (isCssSpace(text[end])) end++;
    return { value: cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "\uFFFD" : String.fromCodePoint(cp), end };
  }
  const cp = text.codePointAt(k + 1)!;
  return { value: String.fromCodePoint(cp), end: k + 1 + (cp > 0xffff ? 2 : 1) };
}

function stringEscapeEnd(text: string, k: number): number {
  const next = text[k + 1];
  if (next === undefined) return k + 1;
  if (next === "\r" && text[k + 2] === "\n") return k + 3;
  if (isNewline(next)) return k + 2;
  return escapeAt(text, k).end;
}

export function unescapeCss(s: string): string {
  if (!s.includes("\\")) return s;
  let out = "";
  let k = 0;
  while (k < s.length) {
    if (s[k] !== "\\") {
      out += s[k];
      k++;
    } else if (k + 1 >= s.length || isNewline(s[k + 1])) {
      k = stringEscapeEnd(s, k);
    } else {
      const e = escapeAt(s, k);
      out += e.value;
      k = e.end;
    }
  }
  return out;
}

export interface CssRef {
  index: number;
  length: number;
  raw: string;
}

export function isNameChar(c: string | undefined): boolean {
  return c !== undefined && (/[\w\-\\]/.test(c) || c.charCodeAt(0) >= 0x80);
}

function functionAt(text: string, i: number): { name: string; open: number } | null {
  const id = identAt(text, i);
  return id.name && text[id.end] === "(" ? { name: id.name.toLowerCase(), open: id.end } : null;
}

function isNonPrintable(c: string): boolean {
  const n = c.charCodeAt(0);
  return n <= 0x08 || n === 0x0b || (n >= 0x0e && n <= 0x1f) || n === 0x7f;
}

export function urlAt(text: string, i: number, fn = functionAt(text, i)): CssRef | null {
  return urlTokenAt(text, i, fn)?.ref ?? null;
}

function urlTokenAt(text: string, i: number, fn = functionAt(text, i)): { ref: CssRef | null; end: number } | null {
  if (fn?.name !== "url") return null;
  let k = fn.open + 1;
  while (isCssSpace(text[k])) k++;
  const ok = (end: number, raw: string) => {
    const e = Math.min(end, text.length);
    return { ref: { index: i, length: e - i, raw }, end: e };
  };
  if (text[k] === '"' || text[k] === "'") {
    const s = stringAt(text, k);
    if (s.bad) return { ref: null, end: s.end };
    const close = skipSpaceAndComments(text, s.end);
    return close >= text.length || text[close] === ")" ? ok(close + 1, s.raw) : { ref: null, end: s.end };
  }
  const start = k;
  while (k < text.length) {
    const c = text[k]!;
    if (c === ")") return ok(k + 1, text.slice(start, k));
    if (isCssSpace(c)) {
      const close = skipSpace(text, k);
      return close >= text.length || text[close] === ")" ? ok(close + 1, text.slice(start, k)) : { ref: null, end: badUrlEnd(text, k) };
    }
    if (c === '"' || c === "'" || c === "(" || isNonPrintable(c)) return { ref: null, end: badUrlEnd(text, k) };
    if (c === "\\") {
      if (isNewline(text[k + 1])) return { ref: null, end: badUrlEnd(text, k) };
      k = escapeAt(text, k).end;
    } else k++;
  }
  return ok(text.length, text.slice(start));
}

function badUrlEnd(text: string, k: number): number {
  while (k < text.length) {
    const c = text[k];
    if (c === ")") return k + 1;
    k = c === "\\" && !isNewline(text[k + 1]) ? escapeAt(text, k).end : k + 1;
  }
  return text.length;
}

export function afterName(text: string, i: number, fn = functionAt(text, i)): number {
  const u = urlTokenAt(text, i, fn);
  if (u) return u.end;
  return fn ? fn.open : Math.max(identAt(text, i).end, i + 1);
}

function skipSpace(text: string, i: number): number {
  while (isCssSpace(text[i])) i++;
  return i;
}

export function isUrlEntry(entry: string): boolean {
  return urlAt(entry.trim(), 0) !== null;
}

export function urlTokens(text: string): CssRef[] {
  const found: CssRef[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "*") i = commentEnd(text, i);
    else if (c === '"' || c === "'") i = stringAt(text, i).end;
    else if (isNameChar(c)) {
      const u = urlTokenAt(text, i);
      if (u?.ref) found.push(u.ref);
      i = u ? u.end : afterName(text, i);
    } else i++;
  }
  return found;
}

export function hasCssRefs(text: string): boolean {
  if (/url\(|image-set\(/i.test(text)) return true;
  return text.includes("\\") && (urlTokens(text).length > 0 || imageSetStrings(text).length > 0 || customPropertyStrings(text, "decl").length > 0);
}

function isImageSet(name: string): boolean {
  return name === "image-set" || name === "-webkit-image-set";
}

export function identAt(text: string, i: number): { name: string; end: number } {
  let name = "";
  let k = i;
  while (k < text.length) {
    const c = text[k]!;
    if (c === "\\") {
      const next = text[k + 1];
      if (isNewline(next)) break;
      const e = escapeAt(text, k);
      name += e.value;
      k = e.end;
    } else if (/[\w-]/.test(c) || c.charCodeAt(0) >= 0x80) {
      name += c;
      k++;
    } else break;
  }
  return { name, end: k };
}

export function isImportAt(text: string, i: number): boolean {
  return identAt(text, i).name.toLowerCase() === "import";
}

export function stringAt(text: string, i: number): { end: number; raw: string; bad: boolean } {
  const quote = text[i];
  let k = i + 1;
  while (k < text.length) {
    const c = text[k];
    if (c === quote) return { end: k + 1, raw: text.slice(i + 1, k), bad: false };
    if (isNewline(c)) return { end: k, raw: text.slice(i + 1, k), bad: true };
    k = c === "\\" ? stringEscapeEnd(text, k) : k + 1;
  }
  return { end: text.length, raw: text.slice(i + 1), bad: false };
}

export function commentEnd(text: string, i: number): number {
  const end = text.indexOf("*/", i + 2);
  return end < 0 ? text.length : end + 2;
}

const SUBSTITUTION_FUNCTIONS = new Set(["var", "env", "attr", "if", "inherit"]);

function isSubstitution(name: string): boolean {
  return name.startsWith("--") || SUBSTITUTION_FUNCTIONS.has(name);
}

function scanImageSet(text: string, from: number, found: CssRef[], substituted: CssRef[] = []): number {
  const open: boolean[] = [];
  let atOption = true;
  let i = from;
  while (i < text.length) {
    const c = text[i]!;
    if (isCssSpace(c)) {
      i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = commentEnd(text, i);
    } else if (c === '"' || c === "'") {
      const s = stringAt(text, i);
      if (!s.bad) {
        const ref = { index: i, length: s.end - i, raw: s.raw };
        if (!open.length && atOption) found.push(ref);
        else if (open.at(-1)) substituted.push(ref);
      }
      atOption = false;
      i = s.end;
    } else if (isNameChar(c)) {
      atOption = false;
      const fn = functionAt(text, i);
      if (fn && isImageSet(fn.name)) {
        i = scanImageSet(text, fn.open + 1, found, substituted);
      } else if (fn && fn.name !== "url") {
        open.push(isSubstitution(fn.name));
        i = fn.open + 1;
      } else i = afterName(text, i, fn);
    } else {
      atOption = false;
      if (c === "(") open.push(false);
      else if (c === ")") {
        if (!open.length) return i + 1;
        open.pop();
      } else if (c === "," && !open.length) atOption = true;
      i++;
    }
  }
  return i;
}

export function imageSetStrings(text: string): CssRef[] {
  const found: CssRef[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "*") i = commentEnd(text, i);
    else if (c === '"' || c === "'") i = stringAt(text, i).end;
    else if (isNameChar(c)) {
      const fn = functionAt(text, i);
      i = fn && isImageSet(fn.name) ? scanImageSet(text, fn.open + 1, found) : afterName(text, i, fn);
    } else i++;
  }
  return found;
}

export function isCustomProperty(prop: string): boolean {
  return identAt(prop, 0).name.startsWith("--");
}

export type StringScope = "value" | "list" | "decl";

export function holdsSubstitutedValue(name: string, blocks: readonly string[]): boolean {
  if (name.startsWith("--")) return true;
  const prop = name.toLowerCase();
  return (prop === "initial-value" && blocks.at(-1) === "property") || (prop === "result" && blocks.includes("function"));
}

export function customPropertyStrings(text: string, scope: StringScope): CssRef[] {
  const found: CssRef[] = [];
  const list = scope === "list";
  let inValue = scope === "value";
  let atStart = true;
  let depth = 0;
  const blocks: string[] = [];
  let prelude: string | null = null;
  const calls: string[] = [];
  const inCall = () => !!calls.length && isSubstitution(calls.at(-1)!) && calls.some((n) => n.startsWith("--"));
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "*") {
      i = commentEnd(text, i);
    } else if (isCssSpace(c)) {
      i++;
    } else if (c === '"' || c === "'") {
      const s = stringAt(text, i);
      if ((inValue || prelude === "function" || inCall()) && !s.bad) found.push({ index: i, length: s.end - i, raw: s.raw });
      atStart = false;
      i = s.end;
    } else if (list && !inValue && c === "@") {
      const id = identAt(text, i + 1);
      prelude = id.name.toLowerCase();
      atStart = false;
      i = Math.max(id.end, i + 1);
    } else if (isNameChar(c)) {
      const fn = functionAt(text, i);
      if (list && !inValue && atStart && !fn) {
        const id = identAt(text, i);
        const colon = skipSpaceAndComments(text, id.end);
        if (text[colon] === ":" && holdsSubstitutedValue(id.name, blocks)) {
          inValue = true;
          depth = 0;
          atStart = false;
          i = colon + 1;
          continue;
        }
      }
      atStart = false;
      if (fn && isImageSet(fn.name)) i = scanImageSet(text, fn.open + 1, [], found);
      else if (!inValue && fn && fn.name !== "url") {
        calls.push(fn.name);
        i = fn.open + 1;
      } else i = afterName(text, i, fn);
    } else {
      if (!inValue) {
        if (c === "(") calls.push("");
        else if (c === ")") calls.pop();
        else if (c === ";" || c === "{" || c === "}") calls.length = 0;
      }
      if (inValue && (c === "(" || c === "[" || c === "{")) depth++;
      else if (inValue && (c === ")" || c === "]" || c === "}") && depth > 0) depth--;
      else if (list) {
        if (inValue && depth === 0 && (c === ";" || c === "}")) inValue = false;
        if (!inValue && c === "{") {
          blocks.push(prelude ?? "");
          prelude = null;
        } else if (!inValue && c === "}") {
          blocks.pop();
          prelude = null;
        } else if (!inValue && c === ";") prelude = null;
      }
      atStart = list && !inValue && (c === ";" || c === "{" || c === "}");
      i++;
    }
  }
  return found;
}

export interface ImportParams {
  url: string;
  layer: string | null;
  supports: string | null;
  media: string;
}

export function parseImport(params: string): ImportParams | null {
  const start = skipSpaceAndComments(params, 0);
  let raw: string;
  let end: number;
  if (params[start] === '"' || params[start] === "'") {
    const s = stringAt(params, start);
    if (s.bad) return null;
    raw = s.raw;
    end = s.end;
  } else {
    const u = urlAt(params, start);
    if (!u) return null;
    raw = u.raw;
    end = start + u.length;
  }
  let rest = params.slice(skipSpaceAndComments(params, end)).trim();
  let layer: string | null = null;
  const layerMatch = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$|supports\()/i.exec(rest);
  if (layerMatch) {
    layer = layerMatch[1] ?? "";
    rest = rest.slice(layerMatch[0].length).trim();
  }
  let supports: string | null = null;
  if (/^supports\(/i.test(rest)) {
    let depth = 0;
    let i = "supports".length;
    for (; i < rest.length; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")" && --depth === 0) break;
    }
    supports = rest.slice("supports(".length, i).trim();
    rest = rest.slice(i + 1).trim();
  }
  return { url: unescapeCss(raw), layer, supports, media: rest };
}

export function groupEnd(text: string, i: number): number {
  if (text[i] !== "(") return stringAt(text, i).end;
  let depth = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === "\\") k++;
    else if (c === '"' || c === "'") k = stringAt(text, k).end - 1;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return k + 1;
  }
  return text.length;
}
