import { readFileSync } from "node:fs";
import { join } from "node:path";
import { META_FILE } from "@page-archiver/core";
import { LibraryError, uncheckable } from "./errors.ts";
import { pathIn, RELISTED } from "./layout.ts";
import { isPageId } from "./mark-names.ts";

function idIn(root: string, dir: string): string {
  const { id } = JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as { id?: unknown };
  if (typeof id !== "string" || !isPageId(id)) throw new Error("meta.json has no valid id");
  return id;
}

export function openPathIn(root: string, page: { id: string; dir: string }, file: string): string {
  const path = pathIn(root, page.dir, file);
  let held: string;
  try {
    held = idIn(root, page.dir);
  } catch (err) {
    if (page.dir.endsWith(`-${page.id}`)) return path;
    throw new LibraryError("page-misplaced", `${uncheckable(page.dir, err)}, and its name is not that of page ${page.id}; ${RELISTED}, and names a folder it cannot read, for you to repair`, { cause: err });
  }
  if (held !== page.id) throw new LibraryError("page-misplaced", `${page.dir} holds page ${held}, not ${page.id}; ${RELISTED}`);
  return path;
}
