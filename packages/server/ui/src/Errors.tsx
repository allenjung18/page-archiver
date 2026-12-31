import { useEffect, useRef, type RefObject } from "react";
import type { Notice } from "./useJobs.ts";

export interface LoadError {
  message: string;
  retrying: boolean;
  attempt: number;
  gone?: boolean;
  takesFocus?: boolean;
}

export const retrying = <E extends LoadError>(error: E | null) => error && { ...error, retrying: true };

export function Failure({ error, what, onRetry, boxRef }: { error: LoadError; what?: string; onRetry: () => void; boxRef?: RefObject<HTMLParagraphElement | null> }) {
  const ownBox = useRef<HTMLParagraphElement>(null);
  const box = boxRef ?? ownBox;
  useEffect(() => {
    if (error.takesFocus) box.current?.focus();
  }, [box, error.takesFocus]);
  return (
    <p className="error" ref={box} tabIndex={-1}>
      <span key={error.attempt} role="alert">
        {what && `${what}: `}
        {error.message}
      </span>{" "}
      {!error.gone && (
        <button type="button" onClick={onRetry}>
          {error.retrying ? "Trying again…" : "Try again"}
        </button>
      )}
    </p>
  );
}

export function Notices({ notices }: { notices: Record<string, Notice | undefined> }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollTo(0, 0);
  }, [notices]);
  return (
    <div className="notices" ref={box}>
      {(["error", "warnings"] as const).flatMap((kind) =>
        Object.entries(notices).map(
          ([key, notice]) =>
            notice?.[kind] && (
              <p key={`${kind} ${key}`} className="error" role="alert">
                {notice[kind]}
              </p>
            ),
        ),
      )}
    </div>
  );
}
