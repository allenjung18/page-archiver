import { existsSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { CAPTURE_FILES, META_FILE } from "@page-archiver/core";
import { isIndexFile, mayBeIndex } from "./index-file.ts";
import { DB_FILE, isCaptureDir, listCaptureFolders, readMeta } from "./layout.ts";
import { isPageId, parseMark } from "./mark-names.ts";

const MOST_LINKS = 40;

const isNamedAsPage = (dir: string): boolean => dir.at(-13) === "-" && isPageId(dir.slice(-12).toLowerCase());

const holdsRemains = (root: string, dir: string): boolean =>
  isNamedAsPage(dir) && CAPTURE_FILES.some((file) => existsSync(join(root, dir, file)));

function isListed(root: string, dir: string): boolean {
  try {
    return dir.toLowerCase().endsWith(`-${readMeta(root, dir).id}`);
  } catch {
    return isNamedAsPage(dir) && existsSync(join(root, dir, META_FILE));
  }
}

const isDenied = (err: unknown): boolean => ["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "");

function listsPages(root: string, whenHidden = false): boolean {
  if (mayBeIndex(join(root, DB_FILE))) return true;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (err) {
    return whenHidden && isDenied(err);
  }
  try {
    return names.some((name) => parseMark(name) !== null) || listCaptureFolders(root).some((dir) => isListed(root, dir));
  } catch {
    return true;
  }
}

function upFrom(folder: string): string[] {
  const above = dirname(folder);
  return above === folder ? [folder] : [folder, ...upFrom(above)];
}

interface Keeper {
  path: string;
  isLibrary: boolean;
}

function keeperNamed(path: string): Keeper | null {
  const kept = keeperOf(path);
  if (!kept) return null;
  if (listsPages(kept.root, true)) return { path: kept.root, isLibrary: true };
  return { path: join(kept.root, ...relative(kept.root, kept.at).split(sep).slice(0, 3)), isLibrary: false };
}

export function libraryAround(folder: string): Keeper | null {
  let dir = resolve(folder);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const library = upFrom(realpathSync(dir)).find((above) => listsPages(above));
  if (library) return { path: library, isLibrary: true };
  return keeperNamed(resolve(folder));
}

function linkedTo(file: string): string | null {
  try {
    return readlinkSync(file);
  } catch {
    return null;
  }
}

const partsOf = (path: string): string[] => path.split(sep).filter((part) => part !== "" && part !== ".");

function placesOf(file: string): string[] {
  const { root } = parse(resolve(file));
  const places: string[] = [];
  let at = root;
  let left = partsOf(isAbsolute(file) ? file : `${process.cwd()}${sep}${file}`);
  while (left.length > 0 && places.length <= MOST_LINKS) {
    const [part, ...rest] = left;
    const next = join(at, part!);
    const target = linkedTo(next);
    if (target !== null) {
      places.push(join(next, ...rest));
      if (isAbsolute(target)) at = root;
      left = [...partsOf(target), ...rest];
    } else {
      at = next;
      left = rest;
    }
  }
  return [...places, join(at, ...left)];
}

function isPageFolder(root: string, dir: string): boolean {
  if (!isCaptureDir(dir)) return false;
  if (existsSync(join(root, dir, META_FILE)) || holdsRemains(root, dir)) return true;
  try {
    return isNamedAsPage(dir) && readdirSync(root).some((name) => parseMark(name)?.id === dir.slice(-12).toLowerCase());
  } catch {
    return true;
  }
}

function holdsPage(root: string, dir: string): boolean {
  try {
    readMeta(root, dir);
    return true;
  } catch {
    return false;
  }
}

function keeps(root: string, path: string): boolean {
  const parts = relative(root, path).split(sep);
  if (parts.length === 1) return isIndexFile(parts[0]!) && listsPages(root, true);
  const dir = parts.slice(0, 3).join("/");
  return isPageFolder(root, dir) && (holdsPage(root, dir) || listsPages(root, true));
}

function keeperOf(path: string): { root: string; at: string } | null {
  for (const at of new Set(placesOf(path))) {
    const root = upFrom(dirname(at)).find((above) => keeps(above, at));
    if (root) return { root, at };
  }
  return null;
}

export function libraryKeeping(file: string): Keeper | null {
  statSync(file, { throwIfNoEntry: false });
  return keeperNamed(file);
}
