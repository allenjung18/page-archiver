import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SMOKE_LIST = fileURLToPath(new URL("../smoke-urls.txt", import.meta.url));

export interface SmokePage {
  label: string;
  url: string;
  expect: string;
  miss?: string;
  line: number;
}

export function normalizeText(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

export function parseSmokeList(text: string): SmokePage[] {
  const pages: SmokePage[] = [];
  const labels = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const content = raw.trim();
    if (!content || content.startsWith("#")) return;
    const fields = content.split(" | ").map((f) => f.trim());
    if (fields.length < 3 || fields.length > 4) {
      throw new Error(`smoke list line ${line}: expected "label | url | text [| miss: reason]", got ${JSON.stringify(content)}`);
    }
    const [label, url, expect, extra] = fields as [string, string, string, string | undefined];
    if (!/^[\w.-]+$/.test(label)) throw new Error(`smoke list line ${line}: label ${JSON.stringify(label)} must be letters, digits, ".", "_" or "-"`);
    if (labels.has(label)) throw new Error(`smoke list line ${line}: label ${label} is used twice`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`smoke list line ${line}: not a URL: ${url}`);
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new Error(`smoke list line ${line}: only http and https pages: ${url}`);
    if (!expect) throw new Error(`smoke list line ${line}: the expected text is empty`);
    const page: SmokePage = { label, url, expect, line };
    if (extra !== undefined) {
      const m = /^miss:\s*(\S.*)$/.exec(extra);
      if (!m) throw new Error(`smoke list line ${line}: the fourth field must be "miss: <reason>", got ${JSON.stringify(extra)}`);
      page.miss = m[1]!;
    }
    labels.add(label);
    pages.push(page);
  });
  return pages;
}

export function readSmokeList(file: string = SMOKE_LIST): SmokePage[] {
  return parseSmokeList(readFileSync(file, "utf8"));
}

