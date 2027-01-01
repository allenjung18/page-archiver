#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, relative, sep } from "node:path";
import { capture, printable, printableLines, READER_FILE, serializeMeta, type Archive } from "@page-archiver/core";
import { libraryAround, libraryKeeping, openLibrary, QueryError, resolveLibraryDir, type Library, type PageRecord, type SearchHit } from "@page-archiver/library";
import { CLOSE_WAIT_MS, DEFAULT_HOST, DEFAULT_PORT, startServer } from "@page-archiver/server";
import { isLibraryCommand, parseLibraryArgs, parseSaveArgs, parseServeArgs, UsageError, type LibraryArgs, type ListArgs, type SaveArgs, type ServeArgs } from "./args.ts";
import { size } from "./text.ts";

const USAGE = `usage: pa <command> [args]

commands:
  save <url>             capture a page into the library (a new version when it holds the URL already)
                         [--tag <tag>]... [--no-reader] [--no-mhtml] [--no-shot] [--no-pdf]
  save <url> -d <dir>    capture a page into a folder: archive.html, reader.html, archive.mhtml,
                         shot.png, shot.pdf and meta.json (same options)
  save <url> -o <file>   capture a page into one self-contained HTML file
                         any save: [--profile <dir>] [--wait-for <selector>] [--dismiss <selector>]...
                         [--no-default-dismiss] [--headed]
  list                   the library's pages, newest first
  search <words>...      full-text search: title, byline, site and the article's text
                         list and search: [--site <site>] [--tag <tag>]... [--since YYYY-MM-DD]
                         [--until YYYY-MM-DD] [--limit <n>] [--json] [--all] (every version);
                         search: [--raw] (FTS5 syntax)
  tag <id> [<tag>...]    add tags to a page (--remove <tag> to take one off); no tags: show them
  open <id>              open a page's archive in the browser (--reader: the reader copy;
                         --print: print the path instead)
  reindex                rebuild library.db from the library's folders
  import <file.html>...  bring in archives the extension downloaded, or pages saved by
                         SingleFile [--url <url>] [--tag <tag>]...
  serve                  the reader UI and the local API on http://127.0.0.1:47320/, opened in the
                         browser; prints the write token [--port <n>] [--no-open]

The library is --library <dir>, else $PA_LIBRARY, else ~/Archive/pages.
PA_NO_OPEN=1 stops serve from opening a browser.`;

function listFiles(archive: Archive): Array<{ path: string; bytes: number }> {
  const f = archive.files!;
  const b = archive.meta.bytes;
  const out = [{ path: f.archive, bytes: b.archive }];
  if (f.reader) out.push({ path: f.reader, bytes: b.reader ?? 0 });
  if (f.mhtml) out.push({ path: f.mhtml, bytes: b.mhtml ?? 0 });
  if (f.png) out.push({ path: f.png, bytes: b.png ?? 0 });
  if (f.pdf) out.push({ path: f.pdf, bytes: b.pdf ?? 0 });
  out.push({ path: f.meta, bytes: Buffer.byteLength(serializeMeta(archive.meta)) });
  return out;
}

const looksLikePage = (folder: string): string => `looks like a library page's folder (${folder} holds a capture, under a year and a month)`;

function refuseLibraryFolder(dir: string): void {
  const around = libraryAround(dir);
  if (!around) return;
  if (around.isLibrary) throw new Error(`not saved: ${dir} is inside the library ${around.path}, whose folders each belong to one page; save without -d to add a version, or save to a folder outside it`);
  throw new Error(`not saved: ${dir} ${looksLikePage(around.path)}; pick another folder name`);
}

async function save(argv: string[]): Promise<number> {
  const args = parseSaveArgs(argv);
  const options = {
    tags: args.tags,
    profileDir: args.profile,
    headed: args.headed,
    waitFor: args.waitFor,
    dismiss: args.dismiss,
    dismissDefaults: args.defaultDismiss,
    server: `http://${DEFAULT_HOST}:${DEFAULT_PORT}/`,
  };
  if (!args.out && !args.dir) return saveToLibrary(args, options);
  if (args.dir) refuseLibraryFolder(args.dir);
  const refuseKept = (path: string) => {
    const keeper = libraryKeeping(path);
    if (!keeper) return;
    if (!keeper.isLibrary) throw new Error(`not saved: ${args.out} is in what ${looksLikePage(keeper.path)}; save to a file in another folder`);
    throw new Error(`not saved: ${args.out} belongs to the library ${keeper.path}, which keeps its index and its pages' folders to itself; save without -o to add a version, or save to a file elsewhere`);
  };
  if (args.out) refuseKept(args.out);
  const archive = await capture(args.url, {
    ...options,
    outFile: args.out,
    checkOutFile: refuseKept,
    outDir: args.dir,
    extras: args.dir ? extrasOf(args) : undefined,
  });
  if (archive.files) {
    console.log(printable(`saved ${args.dir!.split(sep).includes("..") ? dirname(archive.file!) : args.dir}`));
    for (const f of listFiles(archive)) console.log(`  ${basename(f.path)} (${size(f.bytes)})`);
  } else {
    console.log(printable(`saved ${archive.file} (${size(Buffer.byteLength(archive.html))})`));
  }
  printWarnings(archive);
  return 0;
}

function printWarnings(archive: Archive): void {
  for (const w of archive.warnings) console.error(`warning: ${printable(w)}`);
}

function extrasOf(args: SaveArgs) {
  return { reader: !args.skip.reader, mhtml: !args.skip.mhtml, png: !args.skip.png, pdf: !args.skip.pdf };
}

async function saveToLibrary(args: SaveArgs, options: Parameters<Library["save"]>[1]): Promise<number> {
  const lib = openLibrary(resolveLibraryDir(args.library));
  try {
    const { archive, page } = await lib.save(args.url, { ...options, extras: extrasOf(args) });
    console.log(printable(`saved ${page.id} (version ${page.version} of ${page.versions}) ${lib.pathOf(page, "")}`));
    for (const f of listFiles(archive)) console.log(`  ${basename(f.path)} (${size(f.bytes)})`);
    printWarnings(archive);
    return 0;
  } finally {
    lib.close();
  }
}

function pageLine(p: PageRecord): string {
  const tags = p.tags.length ? `  ${p.tags.map((t) => `#${t}`).join(" ")}` : "";
  return printable(`${p.id}  ${p.capturedAt.slice(0, 10)}  v${p.version}/${p.versions}  ${p.site ?? "-"}  ${p.title}${tags}`);
}

function openInBrowser(path: string): Promise<string | null> {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  return new Promise((resolve) => {
    const child = spawn(opener, [path], { detached: true, stdio: "ignore" });
    child.once("error", (err) => resolve(err.message));
    child.once("spawn", () => {
      child.unref();
      resolve(null);
    });
  });
}

const isFiltered = (args: ListArgs): boolean => Boolean(args.site ?? args.since ?? args.until) || args.tags.length > 0;

async function libraryCommand(args: LibraryArgs): Promise<number> {
  const lib = openLibrary(resolveLibraryDir(args.library), { settleOnOpen: args.command !== "reindex", mustExist: args.command !== "import" });
  try {
    switch (args.command) {
      case "list": {
        const pages = lib.list(args);
        if (args.json) console.log(JSON.stringify(pages, null, 2));
        else if (!pages.length) console.error(printable(`${isFiltered(args) ? "no pages match" : "no pages"} in ${lib.root}`));
        else for (const p of pages) console.log(pageLine(p));
        return 0;
      }
      case "search": {
        const hits: SearchHit[] = lib.search(args.query, args);
        if (args.json) console.log(JSON.stringify(hits, null, 2));
        else for (const h of hits) console.log(`${pageLine(h)}\n    ${printable(h.snippet)}`);
        if (!hits.length && !args.json) console.error(printable(`no matches for ${args.query}`));
        return hits.length ? 0 : 1;
      }
      case "tag": {
        const page = args.add.length || args.remove.length ? lib.tag(args.id, args.add, args.remove) : lib.get(args.id);
        console.log(`${page.id}  ${page.tags.length ? printable(page.tags.join(", ")) : "(no tags)"}`);
        return 0;
      }
      case "open": {
        const page = lib.get(args.id);
        const path = lib.openPath(page, args.reader ? READER_FILE : undefined);
        if (!existsSync(path)) throw new Error(`${page.id} has no ${basename(path)}`);
        if (args.print) console.log(path);
        else {
          const failed = await openInBrowser(path);
          if (failed) {
            console.error(printable(`pa: could not open a browser (${failed}); open ${path}`));
            return 1;
          }
          console.log(printable(`opened ${path}`));
        }
        return 0;
      }
      case "reindex": {
        const report = lib.reindex();
        console.log(printable(`indexed ${report.indexed} ${report.indexed === 1 ? "page" : "pages"} in ${lib.root}`));
        for (const s of report.skipped) console.error(printable(`skipped ${s.dir}: ${s.reason}`));
        return report.skipped.length ? 1 : 0;
      }
      case "import": {
        let failed = 0;
        for (const file of args.files) {
          if (looksLikeUrl(file)) {
            failed++;
            console.error("pa: import takes the path of a saved file, not a URL: pa save <url> captures a page");
            continue;
          }
          try {
            const page = await lib.importFile(file, { url: args.url, tags: args.tags });
            console.log(printable(`imported ${file} as ${page.id} (version ${page.version} of ${page.versions}) ${relative(lib.root, lib.pathOf(page, "")) || "."}`));
          } catch (err) {
            failed++;
            console.error(printable(`pa: ${file}: ${(err as Error).message}`));
          }
        }
        return failed ? 1 : 0;
      }
    }
  } finally {
    lib.close();
  }
}

const looksLikeUrl = (arg: string): boolean => /^\s*(?:https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(arg);

const SAME_STOP_MS = 300;

async function serve(args: ServeArgs): Promise<number> {
  const root = resolveLibraryDir(args.library);
  const server = await startServer({ library: root, port: args.port });
  let count: number;
  try {
    count = server.library.list().length;
  } catch (err) {
    await server.close();
    throw err;
  }
  console.log(printable(`page-archiver: serving ${root} (${count} ${count === 1 ? "page" : "pages"}) at ${server.url}`));
  console.log(`write token: ${server.token}`);
  if (args.open && !process.env["PA_NO_OPEN"]) {
    const failed = await openInBrowser(server.url);
    if (failed) console.error(printable(`pa: could not open a browser (${failed}); open ${server.url}`));
  }
  let stoppedAt = 0;
  await new Promise<void>((resolve) => {
    const stop = () => {
      if (stoppedAt && Date.now() - stoppedAt > SAME_STOP_MS) process.exit(130);
      stoppedAt ||= Date.now();
      resolve();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  });
  const { cutOff } = await server.close();
  if (cutOff) console.error(`pa: saves cut off because they were still running after ${CLOSE_WAIT_MS / 1000} seconds: ${cutOff}`);
  return process.exit(0);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command === "save") return await save(rest);
    if (command === "serve") return await serve(parseServeArgs(rest));
    if (isLibraryCommand(command)) return await libraryCommand(parseLibraryArgs(command, rest));
  } catch (err) {
    console.error(printableLines(`pa: ${(err as Error).message}`));
    return err instanceof UsageError || err instanceof QueryError ? 2 : 1;
  }
  console.error(looksLikeUrl(command) ? "pa: a URL is not a command: pa save <url> captures a page" : printable(`pa: unknown command '${command}' (pa help lists them)`));
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
