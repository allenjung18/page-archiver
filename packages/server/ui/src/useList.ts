import { useEffect, useState } from "react";
import * as api from "./api.ts";
import type { Hit, PageRecord, Query } from "./api.ts";
import { retrying, type LoadError } from "./Errors.tsx";

export interface Listing {
  query: Query;
  pages: Array<PageRecord | Hit>;
}

export function useList(query: Query, generation: number, pagesGone: number) {
  const [results, setResults] = useState<Listing | null>(null);
  const [listError, setListError] = useState<LoadError | null>(null);

  useEffect(() => {
    let live = true;
    setListError(retrying);
    const timer = setTimeout(() => {
      api
        .find(query)
        .then((pages) => {
          if (!live) return;
          setResults({ query, pages });
          setListError(null);
        })
        .catch((e: Error) => {
          if (!live) return;
          setResults((r) => (r?.query === query ? r : null));
          setListError({ message: e.message, retrying: false, attempt: generation });
        });
    }, query.q ? 150 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, generation, pagesGone]);

  return { results, listError };
}
