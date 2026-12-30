import { existsSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { META_FILE } from "@page-archiver/core";
import { isIndexFile, mayBeIndex } from "./index-file.ts";
import { captureFolder, DB_FILE, isCaptureDir, listCaptureFolders, readMeta } from "./layout.ts";
import { parseMark } from "./mark-names.ts";

function listsPages(root: string): boolean {
  const listed = (dir: string): boolean => {
    try {
      return captureFolder(readMeta(root, dir)) === dir;
    } catch {
      return false;
    }
  };
  try {
    return mayBeIndex(join(root, DB_FILE)) || listCaptureFolders(root).some(listed);
  } catch {
    return false;
  }
}

function upFrom(folder: string): string[] {
  const above = dirname(folder);
  return above === folder ? [folder] : [folder, ...upFrom(above)];
}

export function libraryAround(folder: string): string | null {
  let dir = resolve(folder);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return upFrom(realpathSync(dir)).find(listsPages) ?? null;
}

function realFolder(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return join(realFolder(dirname(dir)), basename(dir));
  }
}

function linkedTo(file: string): string | null {
  try {
    return readlinkSync(file);
  } catch {
    return null;
  }
}

function placesOf(file: string): string[] {
  const at = join(realFolder(dirname(file)), basename(file));
  const next = linkedTo(at);
  return next === null ? [at] : [at, ...placesOf(isAbsolute(next) ? next : `${dirname(at)}/${next}`)];
}

function isPageFolder(root: string, dir: string): boolean {
  if (!isCaptureDir(dir)) return false;
  if (existsSync(join(root, dir, META_FILE))) return true;
  try {
    return readdirSync(root).some((name) => dir.endsWith(`-${parseMark(name)?.id}`));
  } catch {
    return true;
  }
}

function isKeptBy(root: string, file: string): boolean {
  const parts = relative(root, file).split(sep);
  return parts.length === 1 ? isIndexFile(parts[0]!) : parts.length > 3 && isPageFolder(root, parts.slice(0, 3).join("/"));
}

export function libraryKeeping(file: string): string | null {
  statSync(file, { throwIfNoEntry: false });
  for (const at of new Set([resolve(file), ...placesOf(file)])) {
    const root = upFrom(dirname(at)).find((above) => isKeptBy(above, at) && listsPages(above));
    if (root) return root;
  }
  return null;
}
