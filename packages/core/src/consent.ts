import type { Frame, Page } from "playwright";
import { answeringFrames, FRAME_DEADLINE_MS, inFrame } from "./answers.ts";
import { frameName } from "./frames.ts";

export const DEFAULT_DISMISS_SELECTORS: readonly string[] = [
  "#onetrust-reject-all-handler",
  "#onetrust-accept-btn-handler",
  "#CybotCookiebotDialogBodyButtonDecline",
  "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
  "#didomi-notice-disagree-button",
  "#didomi-notice-agree-button",
  "[data-testid='uc-deny-all-button']",
  "[data-testid='uc-accept-all-button']",
  ".qc-cmp2-summary-buttons button[mode='secondary']",
  ".qc-cmp2-summary-buttons button[mode='primary']",
  "#truste-consent-required",
  "#truste-consent-button",
  ".fc-cta-do-not-consent",
  ".fc-cta-consent",
  ".osano-cm-denyAll",
  ".osano-cm-accept-all",
  ".cc-window .cc-deny",
  ".cc-window .cc-dismiss",
  ".cc-window .cc-allow",
  ".cmplz-deny",
  ".cmplz-accept",
  "[data-tid='banner-decline']",
  "[data-tid='banner-accept']",
  "button[title='Reject all']",
  "button[title='Accept all']",
];

const AFTER_CLICK_MS = 400;

async function dismissIn(frame: Frame, selectors: readonly string[], wanted: () => boolean): Promise<string | undefined> {
  const present = await frame.locator(selectors.join(", ")).count().catch(() => undefined);
  if (present === 0) return undefined;
  for (const selector of selectors) {
    try {
      const target = frame.locator(selector).first();
      if (!(await target.isVisible())) continue;
      if (!wanted()) return undefined;
      await target.click({ timeout: 2_000 });
      await frame.page().waitForTimeout(AFTER_CLICK_MS);
      return selector;
    } catch {
      // a default that is not there, or went away while clicked, is not a problem
    }
  }
  return undefined;
}

export async function dismissConsent(page: Page, warn: (message: string) => void, selectors: readonly string[] = DEFAULT_DISMISS_SELECTORS): Promise<string[]> {
  const clicked: string[] = [];
  for await (const frame of answeringFrames(page)) {
    const selector = await inFrame(page, frame, (wanted) => dismissIn(frame, selectors, wanted)).catch(() => {
      warn(`frame ${frameName(frame.url())}: did not answer within ${FRAME_DEADLINE_MS / 1000} s; its consent buttons were passed over`);
    });
    if (selector) clicked.push(selector);
  }
  return clicked;
}
