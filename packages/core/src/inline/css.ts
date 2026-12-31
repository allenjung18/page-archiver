import postcss, { type AtRule, type ChildNode, type Declaration, type Root } from "postcss";
import { utf8 } from "../bytes.ts";
import { frameName, withoutDataContent } from "../frames.ts";
import type { Resource } from "../resources.ts";
import { atRuleName, groupEnd, honouredImports, parseImport, unescapeImportName, type ImportParams } from "./css-import.ts";
import { afterToken, customPropertyStrings, hasCssRefs, holdsSubstitutedValue, identAt, imageSetStrings, isUrlEntry, skipSpaceAndComments, unescapeCss, urlAt, urlTokens, type CssRef, type StringScope } from "./css-scan.ts";
import type { HeldStrings } from "./held-strings.ts";
import { imageMime } from "./datauri.ts";
import { getAnswer, getFile, getSheet } from "./file.ts";
import { isFontFile, pruneFontSrc, type FontFilter } from "./fonts.ts";
import { fileUri, localRef, pageFragment, percentDecoded, type FileUri } from "./fragment.ts";

export interface CssContext {
  get(url: string): Promise<Resource | null>;
  warn(message: string): void;
  fonts?: FontFilter | undefined;
  fetched?: ((url: string) => boolean) | undefined;
  requested?: ((url: string) => boolean) | undefined;
  quirks?: boolean | undefined;
  page?: string | undefined;
  held?: Pick<HeldStrings, "hold"> | undefined;
}

export const MAX_IMPORT_DEPTH = 16;

export function trimUrl(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end).replace(/[\t\n\r]/g, "");
}

export function resolveCssUrl(raw: string, base: string): string | null {
  const value = trimUrl(unescapeCss(raw));
  if (!value || value.startsWith("#")) return null;
  if (/^(data|about|blob|javascript):/i.test(value)) return null;
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function dataBody(body: string, isBase64: boolean): Uint8Array {
  const decoded = percentDecoded(body);
  if (!isBase64) return decoded;
  let b64 = "";
  for (let i = 0; i < decoded.length; i += 0x8000) b64 += String.fromCharCode(...decoded.slice(i, i + 0x8000));
  b64 = b64.replace(/[\s=]/g, "");
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

export function dataCssText(value: string, anyType = false): string | null {
  const v = trimUrl(value);
  const m = /^data:([^,]*),/i.exec(v);
  if (!m) return null;
  const params = (m[1] ?? "").split(";").map((p) => p.trim().toLowerCase());
  if (params[0] !== "text/css" && !anyType) return null;
  const isBase64 = params.length > 1 && params.at(-1) === "base64";
  let body = v.slice(m[0].length);
  const hash = body.indexOf("#");
  if (hash >= 0) body = body.slice(0, hash);
  return decode(dataBody(body, isBase64));
}

function importLabel(params: string): string {
  const text = unescapeCss(params).replace(/[\t\n\r]/g, "");
  return /data:/i.test(text) ? withoutDataContent(text) : params;
}

function isRelativeRef(raw: string): boolean {
  const value = trimUrl(unescapeCss(raw));
  return !!value && !value.startsWith("#") && !/^[a-z][a-z\d+.-]*:/i.test(value);
}

export const UNFETCHED_URL = 'url("data:,")';

export function unfetchedNote(what: string, url: string): string {
  return ` page-archiver unfetched${what ? ` ${what}` : ""}: ${url.replace(/\*\//g, "*%2F")} `;
}

function atKeywords(css: string, name: string): number[] {
  const found: number[] = [];
  let i = 0;
  while (i < css.length) {
    const starts = css[i] === "@" && (css.startsWith("<!--", i - 4) || !/[\w\-\\]/.test(css[i - 1] ?? ""));
    if (starts && identAt(css, i + 1).name.toLowerCase() === name) found.push(i);
    i = afterToken(css, i);
  }
  return found;
}

function namespaceUrls(css: string): Set<number> {
  return new Set(
    atKeywords(css, "namespace").map((at) => {
      const start = skipSpaceAndComments(css, identAt(css, at + 1).end);
      return urlAt(css, start) ? start : skipSpaceAndComments(css, identAt(css, start).end);
    }),
  );
}

function cssUrls(text: string): CssRef[] {
  const all = [...urlTokens(text), ...(/image-set\(|\\/i.test(text) ? imageSetStrings(text) : [])].sort((a, b) => a.index - b.index);
  const names = namespaceUrls(text);
  const refs: CssRef[] = [];
  for (const r of all) {
    if (names.has(r.index)) continue;
    const prev = refs.at(-1);
    if (!prev || r.index >= prev.index + prev.length) refs.push(r);
  }
  return refs;
}

const unfetchedUrl = (url: string) => `${UNFETCHED_URL} /*${unfetchedNote("", url)}*/`;

export function setUrlsAside(css: string, base: string): string {
  if (!hasCssRefs(css)) return css;
  let out = "";
  let last = 0;
  for (const r of cssUrls(css)) {
    const url = resolveCssUrl(r.raw, base);
    if (!url) continue;
    out += css.slice(last, r.index) + unfetchedUrl(url);
    last = r.index + r.length;
  }
  return out + css.slice(last);
}

export async function inlineUrls(
  text: string,
  base: string,
  ctx: CssContext,
  unfetched: (url: string, index: number) => string = unfetchedUrl,
  toUri: FileUri = fileUri,
): Promise<string> {
  if (!hasCssRefs(text)) return text;
  const refs = cssUrls(text);
  const replacements = await Promise.all(
    refs.map(async (r) => {
      const url = resolveCssUrl(r.raw, base);
      if (!url) return /^data:/i.test(base) && isRelativeRef(r.raw) ? UNFETCHED_URL : text.slice(r.index, r.index + r.length);
      const own = pageFragment(url, ctx.page);
      if (own !== null) return localRef(own);
      const res = await getFile(url, ctx);
      return res ? `url("${toUri(res, url)}")` : unfetched(url, r.index);
    }),
  );
  let out = "";
  let last = 0;
  refs.forEach((r, i) => {
    out += text.slice(last, r.index) + replacements[i];
    last = r.index + r.length;
  });
  return out + text.slice(last);
}

export async function inlineCustomPropertyStrings(text: string, base: string, ctx: CssContext, scope: StringScope): Promise<string> {
  const fetched = ctx.fetched;
  if (!fetched || !/["']/.test(text)) return text;
  const requested = ctx.requested ?? fetched;
  const refs = customPropertyStrings(text, scope);
  if (!refs.length) return text;
  const replacements = await Promise.all(
    refs.map(async (r) => {
      const url = resolveCssUrl(r.raw, base);
      const asWritten = text.slice(r.index, r.index + r.length);
      if (!url || !(fetched(url) || requested(url))) return asWritten;
      const res = await getAnswer(url, ctx);
      const mime = res && imageMime(res.mime, res.bytes);
      if (res && !mime) return asWritten;
      const image = res && mime ? `"${fileUri({ ...res, mime }, url)}"` : `"data:" /*${unfetchedNote("", url)}*/`;
      return ctx.held ? ctx.held.hold(asWritten, image) : image;
    }),
  );
  let out = "";
  let last = 0;
  refs.forEach((r, i) => {
    out += text.slice(last, r.index) + replacements[i];
    last = r.index + r.length;
  });
  return out + text.slice(last);
}

function wrap(nodes: ChildNode[], p: ImportParams): ChildNode[] {
  let inner = nodes;
  const box = (name: string, params: string) => {
    const at = postcss.atRule({ name, params });
    at.append(...inner);
    inner = [at];
  };
  if (p.media && p.media.toLowerCase() !== "all") box("media", p.media);
  if (p.supports !== null) box("supports", `(${p.supports})`);
  if (p.layer !== null) box("layer", p.layer);
  return inner;
}

function decode(bytes: Uint8Array): string {
  const text = utf8(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function setImportsAside(css: string, sheetUrl: string): string {
  let out = "";
  let last = 0;
  for (const at of atKeywords(css, "import")) {
    if (at < last) continue;
    const nameEnd = identAt(css, at + 1).end;
    let end = nameEnd;
    while (end < css.length && css[end] !== ";" && css[end] !== "{" && css[end] !== "}") {
      end = css[end] === "(" ? groupEnd(css, end) : afterToken(css, end);
    }
    const p = parseImport(css.slice(nameEnd, end));
    const url = p ? (resolveCssUrl(p.url, sheetUrl) ?? (/^\s*data:/i.test(p.url) ? frameName(p.url) : null)) : null;
    if (css[end] === ";") end++;
    out += css.slice(last, at) + `/*${unfetchedNote("@import", url ?? "(not understood)")}*/`;
    last = end;
  }
  return out + css.slice(last);
}

function holdsCustomValue(decl: Declaration): boolean {
  const blocks: string[] = [];
  for (let p = decl.parent; p && p.type !== "root"; p = p.parent) blocks.unshift(p.type === "atrule" ? atRuleName(p as AtRule) : "");
  return holdsSubstitutedValue(identAt(decl.prop, 0).name, blocks);
}

async function keepLoadedFonts(faces: readonly AtRule[], sheetUrl: string, ctx: CssContext): Promise<void> {
  const fetched = ctx.fetched;
  const urlOf = (entry: string) => {
    const ref = urlAt(entry, 0);
    return ref ? resolveCssUrl(ref.raw, sheetUrl) : null;
  };
  const sources: Declaration[] = [];
  for (const face of faces) {
    if (ctx.fonts?.decide(face) === "drop") face.remove();
    else if (fetched) face.walkDecls(/^src$/i, (decl) => void sources.push(decl));
  }
  if (!fetched) return;
  await Promise.all(
    sources.map(async (decl) => {
      decl.value = await pruneFontSrc(decl.value, {
        isUrl: isUrlEntry,
        fetched: (entry) => {
          const url = urlOf(entry);
          return !!url && fetched(url);
        },
        isFont: async (entry) => {
          const file = await getFile(urlOf(entry)!, ctx);
          return !!file && isFontFile(file.bytes);
        },
      });
    }),
  );
}

const PARSE = { from: undefined, map: false };

const parseReason = (err: unknown) => (err as Error).message.split("\n")[0]!.replace(/(: Unknown word) [^]*/, "$1");

export async function inlineCss(css: string, sheetUrl: string, ctx: CssContext, stack: readonly string[] = []): Promise<string> {
  const label = frameName(sheetUrl);
  let root: Root;
  try {
    root = postcss.parse(css, PARSE);
  } catch (err) {
    ctx.warn(`${label}: CSS did not parse (${parseReason(err)}); url()s inlined, @import set aside`);
    const urls = await inlineUrls(setImportsAside(css, sheetUrl), sheetUrl, ctx);
    return inlineCustomPropertyStrings(urls, sheetUrl, ctx, "list");
  }

  const imports: AtRule[] = [];
  const faces: AtRule[] = [];
  root.walkAtRules(unescapeImportName);
  const honoured = honouredImports(root);
  root.walkAtRules((at) => {
    const name = at.name.toLowerCase();
    if (name === "charset") at.remove();
    else if (honoured.has(at)) imports.push(at);
    else if (name === "import") at.remove();
    else if (name === "font-face") faces.push(at);
  });
  if (faces.length) await keepLoadedFonts(faces, sheetUrl, ctx);

  const chain = [...stack, sheetUrl];
  for (const at of imports) {
    const p = parseImport(at.params);
    const data = p ? dataCssText(p.url, ctx.quirks) : null;
    const url = p ? (data !== null ? trimUrl(p.url) : resolveCssUrl(p.url, sheetUrl)) : null;
    if (!p || !url) {
      ctx.warn(`${label}: @import ${importLabel(at.params)} not understood; dropped`);
      at.remove();
      continue;
    }
    if (chain.includes(url)) {
      ctx.warn(`${label}: @import ${frameName(url)} is a cycle; dropped`);
      at.remove();
      continue;
    }
    if (chain.length > MAX_IMPORT_DEPTH) {
      ctx.warn(`${label}: @import ${frameName(url)} nested deeper than ${MAX_IMPORT_DEPTH}; dropped`);
      at.remove();
      continue;
    }
    let text = data;
    if (text === null) {
      const res = await getSheet(url, ctx);
      if (!res) {
        at.replaceWith(postcss.comment({ text: unfetchedNote("@import", url).trim() }));
        continue;
      }
      text = decode(res.bytes);
    }
    const dropped = (err: unknown) => {
      ctx.warn(`${frameName(url)}: CSS did not parse (${parseReason(err)}); dropped, with the @import in ${label}`);
      at.replaceWith(postcss.comment({ text: `page-archiver dropped @import: ${frameName(url).replace(/\*\//g, "*%2F")} (CSS did not parse)` }));
    };
    try {
      postcss.parse(text, PARSE);
    } catch (err) {
      dropped(err);
      continue;
    }
    const inner = await inlineCss(text, url, ctx, chain);
    let parsed: Root;
    try {
      parsed = postcss.parse(inner, PARSE);
    } catch (err) {
      dropped(err);
      continue;
    }
    at.replaceWith(...wrap(parsed.nodes.slice(), p));
  }

  const decls: Promise<void>[] = [];
  root.walkDecls((decl) => {
    const custom = holdsCustomValue(decl);
    if (hasCssRefs(decl.value) || custom || (/["']/.test(decl.value) && /--|\\/.test(decl.value))) {
      decls.push(
        (async () => {
          const v = hasCssRefs(decl.value) ? await inlineUrls(decl.value, sheetUrl, ctx) : decl.value;
          decl.value = await inlineCustomPropertyStrings(v, sheetUrl, ctx, custom ? "value" : "decl");
        })(),
      );
    }
  });
  root.walkAtRules((at) => {
    if (/["']/.test(at.params) && atRuleName(at) === "function") {
      decls.push(
        (async () => {
          at.params = await inlineCustomPropertyStrings(at.params, sheetUrl, ctx, "value");
        })(),
      );
    }
  });
  await Promise.all(decls);
  return root.toString();
}

export { decode as decodeCss };
export { parseImport } from "./css-import.ts";
export { customPropertyStrings, hasCssRefs, type StringScope } from "./css-scan.ts";
