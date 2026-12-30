import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCaptureDir, listCaptureFolders } from "./layout.ts";
import { carriedName, parseCarried, parseMark, tempName, type Mark, type MarkKind } from "./mark-names.ts";

export interface TagChange {
  had: readonly string[];
  own: readonly string[];
  lost: readonly string[];
}

export interface Carried extends TagChange {
  next?: TagChange | undefined;
  from: string | null;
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

const isTagList = (value: unknown): value is string[] => Array.isArray(value) && value.every((t) => typeof t === "string");

export const writeCarried = (root: string, mark: string, carried: Carried): void => writeAtomic(join(root, carriedName(mark)), JSON.stringify(carried));

function readChange(value: unknown): TagChange | null {
  const { had, own, lost } = (value ?? {}) as Record<string, unknown>;
  return isTagList(had) && isTagList(own) && isTagList(lost) ? { had, own, lost } : null;
}

export function readCarried(root: string, mark: string): Carried | null {
  try {
    const held = JSON.parse(readFileSync(join(root, carriedName(mark)), "utf8")) as Record<string, unknown>;
    const change = readChange(held);
    const { from, fromLatest } = held;
    return change && { ...change, next: readChange(held.next) ?? undefined, from: typeof from === "string" ? from : null, fromLatest: fromLatest === true };
  } catch {
    return null;
  }
}

export function eraseMark(root: string, mark: string): void {
  eraseMarked(root, carriedName(mark));
  eraseMarked(root, mark);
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

export function eraseOrphans(root: string): void {
  for (const carried of readdirSync(root).map(parseCarried)) {
    if (!carried) continue;
    const { file, mark, writer } = carried;
    if (!existsSync(join(root, mark.name)) && !isRunning(mark.stamp) && !isRunning(writer)) eraseMarked(root, file);
  }
}
