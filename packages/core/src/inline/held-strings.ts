import { randomUUID } from "node:crypto";
import postcss, { type AtRule, type Declaration, type Root } from "postcss";
import { allElements, getAttr, setAttr, setStyleText, SVG_NAMESPACE, textOf, type Document } from "../dom.ts";
import { atRuleName } from "./css-import.ts";
import { afterToken, functionAt, identAt, isImageSet, isNameChar } from "./css-scan.ts";

export interface HeldStrings {
  hold(asWritten: string, image: string): string;
  settle(doc: Document): void;
}

interface Uses {
  image: Set<string>;
  text: Set<string>;
  passedTo: Map<string, Set<string>>;
  declaredBy: Map<number, string>;
}

function readValue(value: string): { names: string[]; makesImage: boolean } {
  const names: string[] = [];
  let makesImage = false;
  let i = 0;
  while (i < value.length) {
    if (isNameChar(value[i])) {
      const { name } = identAt(value, i);
      const fn = functionAt(value, i);
      if (name.startsWith("--")) names.push(name);
      if (fn && (isImageSet(fn.name) || fn.name === "src" || fn.name.startsWith("--"))) makesImage = true;
    }
    i = afterToken(value, i);
  }
  return { names, makesImage };
}

function declaredName(decl: Declaration): string | null {
  const name = identAt(decl.prop, 0).name;
  if (name.startsWith("--")) return name;
  const parent = decl.parent;
  if (parent?.type !== "atrule" || atRuleName(parent as AtRule) !== "property") return null;
  return identAt((parent as AtRule).params, 0).name;
}

function inFunction(decl: Declaration): boolean {
  for (let p = decl.parent; p && p.type !== "root"; p = p.parent) if (p.type === "atrule" && atRuleName(p as AtRule) === "function") return true;
  return false;
}

function readDeclaration(decl: Declaration, marks: RegExp, uses: Uses): void {
  const { names, makesImage } = readValue(decl.value);
  const own = declaredName(decl);
  if (own) for (const m of decl.value.matchAll(marks)) uses.declaredBy.set(Number(m[1]), own);
  if (makesImage || inFunction(decl)) {
    for (const name of own ? [own, ...names] : names) uses.image.add(name);
  } else if (own) {
    for (const name of names) uses.passedTo.set(name, (uses.passedTo.get(name) ?? new Set()).add(own));
  } else for (const name of names) uses.text.add(name);
}

function readCss(css: string, marks: RegExp, uses: Uses): void {
  let root: Root;
  try {
    root = postcss.parse(css, { from: undefined, map: false });
  } catch {
    for (const name of readValue(css).names) uses.image.add(name);
    return;
  }
  root.walkDecls((decl) => readDeclaration(decl, marks, uses));
  root.walkAtRules((at) => {
    if (atRuleName(at) === "function") for (const name of readValue(at.params).names) uses.image.add(name);
  });
}

function reaches(name: string, ends: ReadonlySet<string>, passedTo: Uses["passedTo"]): boolean {
  const seen = new Set([name]);
  for (const n of seen) {
    if (ends.has(n)) return true;
    for (const next of passedTo.get(n) ?? []) seen.add(next);
  }
  return false;
}

export function holdStrings(): HeldStrings {
  const held: Array<{ asWritten: string; image: string }> = [];
  const prefix = `page-archiver-string-${randomUUID()}-`;
  const marks = new RegExp(`"${prefix}(\\d+)"`, "g");

  function readUses(doc: Document): Uses {
    const uses: Uses = { image: new Set(), text: new Set(), passedTo: new Map(), declaredBy: new Map() };
    for (const el of allElements(doc)) {
      if (el.tagName === "style") readCss(textOf(el), marks, uses);
      for (const { name, value } of el.attrs) {
        if (name === "style") readCss(value, marks, uses);
        else if (el.namespaceURI === SVG_NAMESPACE && /--|\\/.test(value)) {
          const { names, makesImage } = readValue(value);
          if (makesImage) for (const n of names) uses.image.add(n);
        }
      }
    }
    return uses;
  }

  return {
    hold(asWritten, image) {
      held.push({ asWritten, image });
      return `"${prefix}${held.length - 1}"`;
    },
    settle(doc) {
      if (!held.length) return;
      const { image, text, passedTo, declaredBy } = readUses(doc);
      const isText = (name: string | undefined) => name !== undefined && reaches(name, text, passedTo) && !reaches(name, image, passedTo);
      const settled = (css: string) =>
        css.replace(marks, (_mark, n: string) => {
          const string = held[Number(n)]!;
          return isText(declaredBy.get(Number(n))) ? string.asWritten : string.image;
        });
      for (const el of allElements(doc)) {
        const style = getAttr(el, "style");
        if (style?.includes(prefix)) setAttr(el, "style", settled(style));
        if (el.tagName !== "style") continue;
        const css = textOf(el);
        if (css.includes(prefix)) setStyleText(el, settled(css));
      }
    },
  };
}
