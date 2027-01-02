import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { causeOf, REINDEX_AGAIN } from "./errors.ts";
import { isCaptureDir, listCaptureFolders, type Skipped } from "./layout.ts";
import { carriedName, isStagedName, parseCarried, parseMark, stagedName, tempName, type Mark, type MarkKind } from "./mark-names.ts";

export interface TagChange {
  had: readonly string[];
  own: readonly string[];
  lost: readonly string[];
}

export interface NextChange extends TagChange {
  staged?: string | undefined;
}

export interface Given {
  to: string;
  tags: readonly string[];
  due?: { tags: readonly string[]; staged: string } | undefined;
}

export interface Carried extends TagChange {
  next?: NextChange | undefined;
  given?: Given | undefined;
  hadFirst?: readonly string[] | undefined;
  from: string | null;
  fromDir: string | undefined;
  fromAt?: string | undefined;
  fromLatest: boolean;
}

export const writeFlushed = (path: string, text: string): void => writeFileSync(path, Buffer.from(text), { flush: true });

export function writeAtomic(path: string, text: string): void {
  const temp = tempName(path);
  try {
    writeFlushed(temp, text);
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export function writeStaged(path: string, text: string, record: (staged: string) => void): void {
  const temp = stagedName(path);
  try {
    writeFlushed(temp, text);
    record(basename(temp));
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
  renameSync(temp, path);
}

export const listMarked = (root: string, kind: MarkKind): Mark[] =>
  readdirSync(root)
    .map(parseMark)
    .filter((mark) => mark !== null)
    .filter((mark) => mark.kind === kind);

export const eraseMarked = (root: string, name: string): void => rmSync(join(root, name), { recursive: true, force: true });

export function eraseQuietly(root: string, mark: string): void {
  try {
    eraseMarked(root, mark);
  } catch {
    return;
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const underWay = new Set<string>();

export async function whileUnderWay<T>(mark: string, save: () => Promise<T>): Promise<T> {
  underWay.add(mark);
  try {
    return await save();
  } finally {
    underWay.delete(mark);
  }
}

export const isUnderWay = (mark: string, pid: number): boolean => pid !== process.pid || underWay.has(mark);

const isTagList = (value: unknown): value is string[] => Array.isArray(value) && value.every((t) => typeof t === "string");

export const writeCarried = (root: string, mark: string, carried: Carried): void => writeAtomic(join(root, carriedName(mark)), JSON.stringify(carried));

function readChange(value: unknown): TagChange | null {
  const { had, own, lost } = (value ?? {}) as Record<string, unknown>;
  return isTagList(had) && isTagList(own) && isTagList(lost) ? { had, own, lost } : null;
}

function readNext(value: unknown): NextChange | undefined {
  const change = readChange(value);
  const { staged } = (value ?? {}) as Record<string, unknown>;
  return change ? { ...change, staged: isStagedName(staged) ? staged : undefined } : undefined;
}

function readGiven(value: unknown): Given | undefined {
  const { to, tags, due } = (value ?? {}) as Record<string, unknown>;
  if (typeof to !== "string" || !isTagList(tags)) return undefined;
  const pending = (due ?? {}) as Record<string, unknown>;
  return { to, tags, due: isTagList(pending.tags) && isStagedName(pending.staged) ? { tags: pending.tags, staged: pending.staged } : undefined };
}

export function readCarried(root: string, mark: string): Carried | null {
  try {
    const held = JSON.parse(readFileSync(join(root, carriedName(mark)), "utf8")) as Record<string, unknown>;
    const change = readChange(held);
    const { hadFirst, from, fromDir, fromAt, fromLatest } = held;
    return change && { ...change, next: readNext(held.next), given: readGiven(held.given), hadFirst: isTagList(hadFirst) ? hadFirst : undefined, from: typeof from === "string" ? from : null, fromDir: typeof fromDir === "string" ? fromDir : undefined, fromAt: typeof fromAt === "string" ? fromAt : undefined, fromLatest: fromLatest === true };
  } catch {
    return null;
  }
}

export function eraseMark(root: string, mark: string): void {
  try {
    eraseMarked(root, mark);
  } finally {
    eraseMarked(root, carriedName(mark));
  }
}

export function eraseMarkQuietly(root: string, mark: string): void {
  eraseQuietly(root, mark);
  eraseQuietly(root, carriedName(mark));
}

export const folderEnding = (root: string, id: string): string | null => listCaptureFolders(root).find((found) => found.endsWith(`-${id}`)) ?? null;

export function markedFolder(root: string, name: string, id: string): string | null {
  const dir = readFileSync(join(root, name), "utf8");
  const named = isCaptureDir(dir) ? dir : null;
  if (named && existsSync(join(root, named))) return named;
  return folderEnding(root, id) ?? named;
}

export function beingWritten(root: string): Set<string | null> {
  const running = listMarked(root, "saving").filter(({ stamp: pid }) => isRunning(pid));
  return new Set(
    running.flatMap(({ name, id }) => {
      try {
        return [markedFolder(root, name, id)];
      } catch {
        return [];
      }
    }),
  );
}

export function eraseOrphans(root: string): Skipped[] {
  return readdirSync(root).flatMap((name) => {
    const carried = parseCarried(name);
    if (!carried) return [];
    const { file, mark, writer } = carried;
    if (existsSync(join(root, mark.name)) || isRunning(mark.stamp) || isRunning(writer)) return [];
    try {
      eraseMarked(root, file);
      return [];
    } catch (err) {
      return [{ dir: file, reason: `the notes of a save that has ended could not be erased (${causeOf(err)}); put that right, ${REINDEX_AGAIN}` }];
    }
  });
}
