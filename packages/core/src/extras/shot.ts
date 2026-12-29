import type { JSHandle, Page } from "playwright";

export const PNG_FILE = "shot.png";
export const PDF_FILE = "shot.pdf";

export function screenshotPng(page: Page): Promise<Buffer> {
  return page.screenshot({ fullPage: true, animations: "disabled", caret: "hide", type: "png" });
}

export function printPdf(page: Page): Promise<Buffer> {
  return page.pdf({ printBackground: true, preferCSSPageSize: true, format: "A4" });
}

export async function withSecretsHidden<T>(page: Page, bundle: string, shoot: () => Promise<T>): Promise<T> {
  const script = `(() => { ${bundle}\n; return PageArchiverSerializer.hideSecretFields(); })()`;
  const hidden: JSHandle[] = [];
  try {
    for (const frame of page.frames()) {
      try {
        hidden.push(await frame.evaluateHandle(script));
      } catch (err) {
        if (!frame.isDetached()) throw err;
      }
    }
    return await shoot();
  } finally {
    await Promise.all(hidden.map((show) => show.evaluate((fn) => (fn as () => void)()).catch(() => undefined)));
  }
}
