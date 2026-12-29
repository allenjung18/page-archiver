import type { Frame, JSHandle, Page } from "playwright";

export const PNG_FILE = "shot.png";
export const PDF_FILE = "shot.pdf";

export function screenshotPng(page: Page): Promise<Buffer> {
  return page.screenshot({ fullPage: true, animations: "disabled", caret: "hide", type: "png" });
}

export function printPdf(page: Page): Promise<Buffer> {
  return page.pdf({ printBackground: true, preferCSSPageSize: true, format: "A4" });
}

interface SecretMask {
  count: number;
  hidden(): boolean;
  show(): void;
}

export const UNHIDDEN = "a secret field could not be hidden";

export async function withSecretsHidden<T>(page: Page, bundle: string, shoot: () => Promise<T>): Promise<T> {
  const script = `(() => { ${bundle}\n; return PageArchiverSerializer.hideSecretFields(); })()`;
  const masks = new Map<Frame, JSHandle<SecretMask>>();
  const hide = async (frame: Frame) => {
    try {
      const mask = (await frame.evaluateHandle(script)) as JSHandle<SecretMask>;
      masks.set(frame, mask);
      return await mask.evaluate((m) => m.count);
    } catch (err) {
      if (!frame.isDetached()) throw err;
      return 0;
    }
  };
  const check = async () => {
    for (const [frame, mask] of masks) {
      if (frame.isDetached()) continue;
      if (!(await mask.evaluate((m) => m.hidden()))) throw new Error(UNHIDDEN);
    }
  };
  try {
    for (const frame of page.frames()) await hide(frame);
    const shot = await shoot();
    for (const frame of page.frames()) {
      if (!masks.has(frame) && (await hide(frame)) > 0) throw new Error(UNHIDDEN);
    }
    await check();
    return shot;
  } finally {
    await Promise.all(Array.from(masks.values(), (mask) => mask.evaluate((m) => m.show()).catch(() => undefined)));
  }
}
