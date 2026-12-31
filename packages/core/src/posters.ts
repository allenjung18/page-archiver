import type { Frame, Locator, Page } from "playwright";
import { answeringFrames, answers, FRAME_DEADLINE_MS, inFrame, inTime } from "./answers.ts";
import { UNANSWERED, UNHIDDEN, withSecretsHidden } from "./extras/shot.ts";
import { frameName } from "./frames.ts";
import { POSTER_FRAME_ATTRIBUTE, VIDEO_RATIO_ATTRIBUTE } from "./inline/media.ts";

export const MAX_POSTER_FRAMES = 20;
export const VIDEO_READY_MS = 3_000;

async function videosReady(frame: Frame): Promise<number> {
  return frame.locator("video").evaluateAll(async (videos: HTMLVideoElement[], capMs: number) => {
    const loading = videos.filter((v) => v.readyState < 2 && v.preload !== "none" && (v.currentSrc || v.src));
    await Promise.race([
      Promise.all(loading.map((v) => new Promise((r) => v.addEventListener("loadeddata", r, { once: true })))),
      new Promise((r) => setTimeout(r, capMs)),
    ]);
    return videos.length;
  }, VIDEO_READY_MS);
}

async function shootVideo(page: Page, bundle: string, video: Locator): Promise<Buffer> {
  for (const frame of page.frames()) {
    if (frame !== page.mainFrame() && !(await answers(frame))) throw new Error(`${UNHIDDEN} (${UNANSWERED})`);
  }
  return withSecretsHidden(page, bundle, () => video.screenshot({ timeout: 5_000 }));
}

async function posterFrame(frame: Frame, i: number, shoot: (video: Locator) => Promise<Buffer>, wanted: () => boolean, warn: (message: string) => void): Promise<boolean> {
  const video = frame.locator("video").nth(i);
  try {
    if (!(await video.isVisible())) return false;
    const box = await video.boundingBox();
    if (!box || box.width < 2 || box.height < 2) return false;
    const shows = await video.evaluate((v: HTMLVideoElement) => v.readyState >= 2 || Boolean(v.poster));
    if (!shows) return false;
    const restore = await video.evaluateHandle((v: HTMLVideoElement) => {
      const read = <K extends keyof Element>(e: Element, name: K) => Reflect.get(v, name, e) as Element[K];
      const saved: [Element, number, number][] = [];
      for (let e: Element | null = v; e; ) {
        const root: Node = read(e, "getRootNode").call(e);
        e = read(e, "parentElement") ?? (root instanceof ShadowRoot ? root.host : null);
        if (e) saved.push([e, read(e, "scrollLeft"), read(e, "scrollTop")]);
      }
      const x = window.scrollX;
      const y = window.scrollY;
      return () => {
        for (const [e, left, top] of saved) Reflect.apply(read(e, "scrollTo"), e, [{ left, top, behavior: "instant" }]);
        window.scrollTo({ left: x, top: y, behavior: "instant" });
      };
    });
    let png: Buffer;
    try {
      if (!wanted()) return false;
      png = await shoot(video);
    } finally {
      await restore.evaluate((put) => put()).catch(() => undefined);
      await restore.dispose().catch(() => undefined);
    }
    if (!wanted()) return false;
    await video.evaluate(
      (v: HTMLVideoElement, [frameName, ratioName, uri]) => {
        v.setAttribute(frameName, uri);
        if (v.videoWidth > 0 && v.videoHeight > 0) v.setAttribute(ratioName, `${v.videoWidth} / ${v.videoHeight}`);
      },
      [POSTER_FRAME_ATTRIBUTE, VIDEO_RATIO_ATTRIBUTE, `data:image/png;base64,${png.toString("base64")}`] as const,
    );
    return true;
  } catch (err) {
    const src = await video.evaluate((v: HTMLVideoElement) => v.currentSrc || v.src).catch(() => "");
    warn(`video ${frameName(src) || `#${i + 1}`}: no poster frame (${(err as Error).message.split("\n")[0]})`);
  }
  return false;
}

export async function capturePosterFrames(page: Page, bundle: string, warn: (message: string) => void): Promise<number> {
  let done = 0;
  let shot: Promise<unknown> = Promise.resolve();
  const shoot = (video: Locator) => {
    const png = shootVideo(page, bundle, video);
    shot = png.catch(() => undefined);
    return png;
  };
  const posterFrames = async (frame: Frame, wanted: () => boolean) => {
    const count = await (frame === page.mainFrame() ? videosReady(frame) : inTime(videosReady(frame), FRAME_DEADLINE_MS));
    for (let i = 0; i < count && wanted() && done < MAX_POSTER_FRAMES; i++) if (await posterFrame(frame, i, shoot, wanted, warn)) done++;
  };
  for await (const frame of answeringFrames(page)) {
    if (!frame.isDetached()) await inFrame(page, frame, (wanted) => posterFrames(frame, wanted)).catch(() => undefined);
    await shot;
  }
  return done;
}
