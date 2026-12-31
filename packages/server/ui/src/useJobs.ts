import { useState } from "react";
import type { PageRecord } from "./api.ts";

export interface Notice {
  error?: string | undefined;
  warnings?: string | undefined;
}

export type Job = () => Promise<{ next: string | null; warnings?: string[] }>;

export function jobKey(page: PageRecord): string {
  return page.url.split("#")[0]!;
}

export function useJobs(refresh: () => void, follow: (id: string, next: string | null) => void) {
  const [jobs, setJobs] = useState<Record<string, string | undefined>>({});
  const [notices, setNotices] = useState<Record<string, Notice | undefined>>({});

  const keepNotice = (key: string) => setNotices((n) => ({ [key]: n[key] }));

  const runJob = async (page: PageRecord, label: string, job: Job) => {
    const key = jobKey(page);
    const name = page.title || page.url;
    const notify = (notice: Notice) => setNotices(({ [key]: old, ...others }) => ({ [key]: { ...old, ...notice }, ...others }));
    notify({ error: undefined });
    setJobs((j) => ({ ...j, [key]: label }));
    try {
      const { next, warnings } = await job();
      if (warnings) notify({ warnings: warnings.length > 0 ? [`${name}: the new version is saved, with warnings`, ...warnings].join("\n") : undefined });
      follow(page.id, next);
    } catch (e) {
      notify({ error: `${name}: ${(e as Error).message}` });
    } finally {
      refresh();
      setJobs((j) => ({ ...j, [key]: undefined }));
    }
  };

  return { jobs, notices, keepNotice, runJob };
}
