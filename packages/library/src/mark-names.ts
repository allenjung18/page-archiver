import { randomInt } from "node:crypto";

export type MarkKind = "saving" | "tagging" | "deleting" | "deleted";

export interface Mark {
  name: string;
  kind: MarkKind;
  id: string;
  stamp: number;
}

export interface CarriedFile {
  file: string;
  mark: Mark;
  writer: number;
}

const ID = "[0-9a-z]{12}";
const PAGE_ID = new RegExp(`^${ID}$`);
const PREFIX = "^\\.(saving|tagging|deleting|deleted)-";
const HAS_PREFIX = new RegExp(PREFIX);
const MARK = new RegExp(`${PREFIX}(${ID})-(\\d+)$`);
const STAGED = /^[^/\\]+\.tmp-\d+$/;
const CARRIED = /^(.+)\.json(?:\.tmp-(\d+))?$/;

export const isPageId = (id: string): boolean => PAGE_ID.test(id);
export const looksLikeMark = (file: string): boolean => HAS_PREFIX.test(file);

export const markName = (kind: MarkKind, id: string, stamp: number): string => `.${kind}-${id}-${stamp}`;
export const carriedName = (mark: string): string => `${mark}.json`;
export const tempName = (path: string): string => `${path}.tmp-${process.pid}`;
export const stagedName = (path: string): string => `${path}.tmp-${randomInt(2 ** 47)}`;
export const isStagedName = (value: unknown): value is string => typeof value === "string" && STAGED.test(value);
export const isTempName = (file: string): boolean => /\.tmp-\d+$/.test(file);
export const deletedName = (deleting: string): string => deleting.replace(/^\.deleting-/, ".deleted-");

export function parseMark(name: string): Mark | null {
  const [, kind, id, stamp] = MARK.exec(name) ?? [];
  return kind && id ? { name, kind: kind as MarkKind, id, stamp: Number(stamp) } : null;
}

export function parseCarried(file: string): CarriedFile | null {
  const [, name, writer] = CARRIED.exec(file) ?? [];
  const mark = name ? parseMark(name) : null;
  return mark?.kind === "saving" ? { file, mark, writer: Number(writer ?? mark.stamp) } : null;
}
