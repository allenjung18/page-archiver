import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { capture, type Archive } from "@page-archiver/core";
import { diffScreenshots } from "../e2e/compare.ts";
import { openOffline, type OfflineOpen } from "../e2e/offline.ts";
import { normalizeText, readSmokeList } from "./list.ts";
import { SMOKE_ROWS_DIR, type SmokeRow } from "./table.ts";

for (const page of readSmokeList()) {
  test(`smoke: ${page.label}`, async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    if (page.miss) test.fail(true, `recorded miss: ${page.miss}`);
    const dir = testInfo.outputPath("capture");
    const problems: string[] = [];
    let archive: Archive | undefined;
    let opened: OfflineOpen | undefined;
    let text = "";
    const writeRow = (row: SmokeRow) => {
      if (page.miss) row.miss = page.miss;
      mkdirSync(SMOKE_ROWS_DIR, { recursive: true });
      writeFileSync(join(SMOKE_ROWS_DIR, `${page.label}.json`), JSON.stringify(row));
    };
    writeRow({
      label: page.label,
      url: page.url,
      result: page.miss ? "miss" : "FAIL",
      problems: ["the test did not finish (an error or its time limit); see the Playwright output"],
      bytes: 0,
      diff: null,
      warnings: [],
      dir,
    });
    try {
      archive = await capture(page.url, { outDir: dir, browser, extras: { reader: true, png: true, mhtml: false, pdf: false } });
    } catch (err) {
      problems.push(`capture failed: ${(err as Error).message.split("\n")[0]}`);
    }
    if (archive?.file) {
      try {
        opened = await openOffline(browser, archive.file, {
          inspect: async (p) => {
            text = await p.evaluate(() => `${document.title}\n${document.body?.innerText ?? ""}`);
          },
        });
      } catch (err) {
        problems.push(`the archive did not open offline: ${(err as Error).message.split("\n")[0]}`);
      }
    }
    if (archive && opened) {
      if (opened.blocked.length) problems.push(`${opened.blocked.length} blocked: ${opened.blocked.slice(0, 3).join(", ")}`);
      const vs = opened.violations;
      if (vs.length) problems.push(`${vs.length} CSP violations: ${vs.slice(0, 3).map((x) => `${x.directive} ${x.blockedURI || x.sample}`).join(", ")}`);
      if (!normalizeText(text).includes(normalizeText(page.expect))) problems.push(`the archive does not contain ${JSON.stringify(page.expect)}`);
    }

    const diff = archive?.png && opened ? diffScreenshots(archive.png, opened.screenshot).ratio : null;
    const failed = problems.length > 0;
    writeRow({
      label: page.label,
      url: page.url,
      result: page.miss ? (failed ? "miss" : "miss passed") : failed ? "FAIL" : "pass",
      problems,
      bytes: archive ? Buffer.byteLength(archive.html) : 0,
      diff,
      warnings: archive?.warnings ?? [],
      dir,
    });
    expect(problems, `${page.label} (${page.url})`).toEqual([]);
  });
}
