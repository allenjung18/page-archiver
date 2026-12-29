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
export const STALLED = "the page stopped answering";
export const MASK_DEADLINE_MS = 5000;
export const SHOT_DEADLINES = 12;

class Overdue extends Error {}

export async function withSecretsHidden<T>(page: Page, bundle: string, shoot: () => Promise<T>, media?: "print", deadlineMs = MASK_DEADLINE_MS): Promise<T> {
  const script = `(() => { ${bundle}\n; return PageArchiverSerializer.hideSecretFields(); })()`;
  const masks = new Map<Frame, JSHandle<SecretMask>>();
  const made: JSHandle<SecretMask>[] = [];
  let over = false;
  const intime = <V>(work: Promise<V>, why = UNHIDDEN, ms = deadlineMs): Promise<V> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Overdue(why)), ms)));
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  const show = (mask: JSHandle<SecretMask>) => intime(mask.evaluate((m) => m.show())).catch(() => undefined);
  const hide = async (frame: Frame) => {
    try {
      const making = (frame.evaluateHandle(script) as Promise<JSHandle<SecretMask>>).then((mask) => {
        if (over) void show(mask);
        else {
          masks.set(frame, mask);
          made.push(mask);
        }
        return mask;
      });
      const mask = await intime(making);
      return await intime(mask.evaluate((m) => m.count));
    } catch (err) {
      if (!frame.isDetached()) throw err;
      return 0;
    }
  };
  const check = async () => {
    for (const [frame, mask] of Array.from(masks)) {
      if (frame.isDetached()) continue;
      const hidden = await intime(mask.evaluate((m) => m.hidden())).catch((err: unknown) => {
        if (err instanceof Overdue) throw err;
        return undefined;
      });
      if (hidden === false || (hidden === undefined && (await hide(frame)) > 0)) throw new Error(UNHIDDEN);
    }
  };
  try {
    if (media) await intime(page.emulateMedia({ media }), STALLED);
    for (const frame of page.frames()) await hide(frame);
    const shot = await intime(shoot(), STALLED, deadlineMs * SHOT_DEADLINES);
    for (const frame of page.frames()) {
      if (!masks.has(frame) && (await hide(frame)) > 0) throw new Error(UNHIDDEN);
    }
    await check();
    return shot;
  } finally {
    over = true;
    await Promise.all(made.map(show));
    if (media) await intime(page.emulateMedia({ media: null })).catch(() => undefined);
  }
}
