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
export const UNCLEARED = "the value of a secret field could not be taken out";
export const UNANSWERED = "a frame that did not answer may hold one";
export const STALLED = "the page stopped answering";
export const MASK_DEADLINE_MS = 5000;
export const SHOT_DEADLINES = 12;

const RELOADED = /execution context was destroyed/i;

class Overdue extends Error {}

export function withSecretsHidden<T>(page: Page, bundle: string, shoot: () => Promise<T>, media?: "print", deadlineMs = MASK_DEADLINE_MS): Promise<T> {
  return withMasks(page, `(() => { ${bundle}\n; return PageArchiverSerializer.hideSecretFields(); })()`, UNHIDDEN, shoot, media, deadlineMs);
}

export function withSecretsCleared<T>(page: Page, bundle: string, copy: () => Promise<T>, deadlineMs = MASK_DEADLINE_MS): Promise<T> {
  return withMasks(page, `(() => { ${bundle}\n; return PageArchiverSerializer.clearSecretValues(); })()`, UNCLEARED, copy, undefined, deadlineMs);
}

async function withMasks<T>(page: Page, script: string, failure: string, shoot: () => Promise<T>, media: "print" | undefined, deadlineMs: number): Promise<T> {
  const masks = new Map<Frame, JSHandle<SecretMask>>();
  const made: JSHandle<SecretMask>[] = [];
  let over = false;
  const unanswered = `${failure} (${UNANSWERED})`;
  const intime = <V>(work: Promise<V>, why = unanswered, ms = deadlineMs): Promise<V> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Overdue(why)), ms)));
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  const show = (mask: JSHandle<SecretMask>) => intime(mask.evaluate((m) => m.show())).catch(() => undefined);
  const hide = async (frame: Frame, again: boolean) => {
    const end = Date.now() + deadlineMs;
    let why = unanswered;
    for (;;) {
      try {
        const making = (frame.evaluateHandle(script) as Promise<JSHandle<SecretMask>>).then((mask) => {
          if (over) void show(mask);
          else {
            masks.set(frame, mask);
            made.push(mask);
          }
          return mask.evaluate((m) => m.count);
        });
        return await intime(making, why, end - Date.now());
      } catch (err) {
        if (frame.isDetached()) return 0;
        if (!again || err instanceof Overdue || !RELOADED.test(String(err))) throw err;
        why = failure;
      }
    }
  };
  const check = async () => {
    for (const [frame, mask] of Array.from(masks)) {
      if (frame.isDetached()) continue;
      const hidden = await intime(mask.evaluate((m) => m.hidden())).catch((err: unknown) => {
        if (err instanceof Overdue) throw err;
        return undefined;
      });
      if (hidden === false || (hidden === undefined && (await hide(frame, false)) > 0)) throw new Error(failure);
    }
  };
  try {
    if (media) await intime(page.emulateMedia({ media }), STALLED);
    for (const frame of page.frames()) await hide(frame, true);
    const shot = await intime(shoot(), STALLED, deadlineMs * SHOT_DEADLINES);
    for (const frame of page.frames()) {
      if (!masks.has(frame) && (await hide(frame, false)) > 0) throw new Error(failure);
    }
    await check();
    return shot;
  } finally {
    over = true;
    await Promise.all(made.map(show));
    if (media) await intime(page.emulateMedia({ media: null })).catch(() => undefined);
  }
}
