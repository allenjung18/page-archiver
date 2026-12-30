import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCaptureDir, listCaptureFolders } from "./layout.ts";

export interface Carried {
  had: readonly string[];
  own: readonly string[];
  lost: readonly string[];
  from: string | null;
  fromLatest: boolean;
}

export const writeFlushed = (path: string, text: string): void => writeFileSync(path, Buffer.from(text), { flush: true });

export function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFlushed(temp, text);
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export function listMarked(root: string, mark: "deleting" | "deleted"): Array<{ name: string; id: string }> {
  return readdirSync(root).flatMap((name) => {
    const [, found, id] = /^\.(deleting|deleted)-([0-9a-z]{12})-\d+$/.exec(name) ?? [];
    return id && found === mark ? [{ name, id }] : [];
  });
}

export const eraseMarked = (root: string, name: string): void => rmSync(join(root, name), { recursive: true, force: true });

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const isTagList = (value: unknown): value is string[] => Array.isArray(value) && value.every((t) => typeof t === "string");

export const writeCarried = (root: string, mark: string, carried: Carried): void => writeAtomic(join(root, `${mark}.json`), JSON.stringify(carried));

export function readCarried(root: string, mark: string): Carried | null {
  try {
    const { had, own, lost, from, fromLatest } = JSON.parse(readFileSync(join(root, `${mark}.json`), "utf8")) as Record<string, unknown>;
    return isTagList(had) && isTagList(own) && isTagList(lost) ? { had, own, lost, from: typeof from === "string" ? from : null, fromLatest: fromLatest === true } : null;
  } catch {
    return null;
  }
}

export function eraseMark(root: string, mark: string): void {
  eraseMarked(root, `${mark}.json`);
  eraseMarked(root, mark);
}

export const folderEnding = (root: string, id: string): string | null => listCaptureFolders(root).find((found) => found.endsWith(`-${id}`)) ?? null;

export function markedFolder(root: string, name: string, id: string): string | null {
  const dir = readFileSync(join(root, name), "utf8");
  const named = isCaptureDir(dir) ? dir : null;
  if (named && existsSync(join(root, named))) return named;
  return folderEnding(root, id) ?? named;
}

export interface Mark {
  file: string;
  name: string;
  id: string;
  pid: number;
}

export function listSaving(root: string, form = /^(\.saving-([0-9a-z]{12})-(\d+))$/): Mark[] {
  return readdirSync(root).flatMap((file) => {
    const [, name, id, pid] = form.exec(file) ?? [];
    return name && id ? [{ file, name, id, pid: Number(pid) }] : [];
  });
}

export function beingWritten(root: string): Set<string | null> {
  const running = listSaving(root).filter(({ pid }) => isRunning(pid));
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
  for (const { file, name, pid } of listSaving(root, /^(\.saving-([0-9a-z]{12})-(\d+))\.json(?:\.tmp-\d+)?$/)) {
    const writer = Number(file.split(".tmp-")[1] ?? pid);
    if (!existsSync(join(root, name)) && !isRunning(pid) && !isRunning(writer)) eraseMarked(root, file);
  }
}
