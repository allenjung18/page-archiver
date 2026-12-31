import type { Page } from "playwright";
import { dismissConsent } from "./consent.ts";
import { resourceKey } from "./recorder.ts";
import { FONTS_CAP_MS, fontsWarning } from "./warnings.ts";

export const IDLE_QUIET_MS = 500;
export const IDLE_CAP_MS = 15_000;
export const MAX_SCROLL_STEPS = 60;

interface FrameLike {
  url(): string;
}

interface RequestLike {
  url?(): string;
  isNavigationRequest?(): boolean;
  frame?(): FrameLike;
}

type RequestEvent = "request" | "requestfinished" | "requestfailed";
type FrameEvent = "framenavigated" | "framedetached";

interface RequestEvents {
  on(event: RequestEvent, fn: (r: RequestLike) => void): unknown;
  on(event: FrameEvent, fn: (f: FrameLike) => void): unknown;
  off(event: RequestEvent, fn: (r: RequestLike) => void): unknown;
  off(event: FrameEvent, fn: (f: FrameLike) => void): unknown;
}

export interface NetworkTracker {
  inflight(): number;
  waitForIdle(quietMs?: number, capMs?: number): Promise<boolean>;
  dispose(): void;
}

function trackDocuments() {
  const asked = new WeakMap<FrameLike, RequestLike[]>();
  const showing = new WeakMap<FrameLike, number>();
  return {
    onRequest(r: RequestLike) {
      if (!r.isNavigationRequest?.()) return;
      const frame = r.frame!();
      asked.set(frame, [...(asked.get(frame) ?? []), r]);
    },
    replacedIn(frame: FrameLike): RequestLike[] {
      const requests = asked.get(frame) ?? [];
      const address = resourceKey(frame.url());
      const before = showing.get(frame) ?? -1;
      const shown = requests.findLastIndex((r, i) => i > before && resourceKey(r.url!()) === address);
      if (shown < 0) return /^https?:/i.test(address) ? [] : requests.slice(0, before + 1);
      showing.set(frame, shown);
      return requests.slice(0, shown);
    },
    allIn: (frame: FrameLike): RequestLike[] => asked.get(frame) ?? [],
  };
}

export function trackNetwork(page: RequestEvents, now: () => number = Date.now): NetworkTracker {
  const pending = new Set<RequestLike>();
  const documents = trackDocuments();
  let lastChange = now();
  const listeners: Array<() => void> = [];
  const changed = () => {
    lastChange = now();
    for (const l of listeners.splice(0)) l();
  };
  const onRequest = (r: RequestLike) => {
    pending.add(r);
    documents.onRequest(r);
    changed();
  };
  const onDone = (r: RequestLike) => {
    if (pending.delete(r)) changed();
  };
  const onNavigated = (f: FrameLike) => documents.replacedIn(f).forEach(onDone);
  const onDetached = (f: FrameLike) => documents.allIn(f).forEach(onDone);
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  page.on("framenavigated", onNavigated);
  page.on("framedetached", onDetached);

  return {
    inflight: () => pending.size,
    waitForIdle(quietMs = IDLE_QUIET_MS, capMs = IDLE_CAP_MS) {
      const deadline = now() + capMs;
      return new Promise<boolean>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (idle: boolean) => {
          const i = listeners.indexOf(check);
          if (i !== -1) listeners.splice(i, 1);
          resolve(idle);
        };
        const check = () => {
          clearTimeout(timer);
          const t = now();
          if (pending.size === 0 && t - lastChange >= quietMs) return finish(true);
          if (t >= deadline) return finish(false);
          const wait = pending.size === 0 ? Math.min(quietMs - (t - lastChange), deadline - t) : deadline - t;
          timer = setTimeout(check, Math.max(1, wait));
          if (!listeners.includes(check)) listeners.push(check);
        };
        check();
      });
    },
    dispose() {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
      page.off("framenavigated", onNavigated);
      page.off("framedetached", onDetached);
    },
  };
}

export interface SettleOptions {
  waitFor?: string | undefined;
  dismiss?: readonly string[] | undefined;
  dismissDefaults?: boolean | undefined;
  idleQuietMs?: number | undefined;
  idleCapMs?: number | undefined;
  waitForTimeoutMs?: number | undefined;
}

export async function settle(page: Page, network: NetworkTracker, opts: SettleOptions = {}): Promise<string[]> {
  const warnings: string[] = [];
  const quiet = opts.idleQuietMs ?? IDLE_QUIET_MS;
  const cap = opts.idleCapMs ?? IDLE_CAP_MS;
  const idle = async (phase: string) => {
    if (!(await network.waitForIdle(quiet, cap))) warnings.push(`network not idle after ${cap / 1000} s (${phase}); captured anyway`);
  };

  await idle("after load");
  if (opts.waitFor) {
    try {
      await page.waitForSelector(opts.waitFor, { state: "attached", timeout: opts.waitForTimeoutMs ?? 15_000 });
    } catch {
      warnings.push(`--wait-for ${opts.waitFor} never appeared; captured anyway`);
    }
    await idle("after wait-for");
  }
  for (const selector of opts.dismiss ?? []) {
    try {
      const target = page.locator(selector).first();
      if (await target.isVisible()) await target.click({ timeout: 2_000 });
    } catch {
      warnings.push(`--dismiss ${selector} could not be clicked`);
    }
  }
  if (opts.dismissDefaults !== false && (await dismissConsent(page, (m) => warnings.push(m))).length) await idle("after dismissing consent");

  const cutShort = await page.evaluate(
    async ({ maxSteps }) => {
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
      const root = () => Reflect.get(Object.getPrototypeOf(document), "documentElement", document) as Element;
      const height = async () => {
        for (let i = 0; i < 60 && !root(); i++) await frame();
        return root().scrollHeight;
      };
      const step = window.innerHeight;
      let y = 0;
      for (let n = 0; y < (await height()) && n < maxSteps; y += step, n++) {
        window.scrollTo({ left: 0, top: y, behavior: "instant" });
        await frame();
        await frame();
      }
      const end = await height();
      window.scrollTo({ left: 0, top: end, behavior: "instant" });
      await frame();
      return y < end;
    },
    { maxSteps: MAX_SCROLL_STEPS },
  );
  if (cutShort) warnings.push(`scrolled ${MAX_SCROLL_STEPS} screens and stopped (endless page?)`);
  await idle("after scrolling");

  const fontsReady = await page.evaluate(async (fontsCapMs) => {
    window.scrollTo({ left: 0, top: 0, behavior: "instant" });
    const fonts = Reflect.get(Object.getPrototypeOf(document), "fonts", document) as FontFaceSet;
    const ready = await Promise.race([fonts.ready.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), fontsCapMs))]);
    const images = Reflect.get(Object.getPrototypeOf(document), "images", document) as HTMLCollectionOf<HTMLImageElement>;
    const decodes = [...images].map((img) => img.decode().catch(() => undefined));
    await Promise.race([Promise.all(decodes), new Promise((r) => setTimeout(r, 5_000))]);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    return ready;
  }, FONTS_CAP_MS);
  if (!fontsReady) warnings.push(fontsWarning(FONTS_CAP_MS));
  return warnings;
}
