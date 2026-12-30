import { useEffect, useState } from "react";
import * as api from "./api.ts";
import type { Facets } from "./api.ts";
import { retrying, type LoadError } from "./Errors.tsx";

export function useFilters(generation: number, pagesGone: number) {
  const [facets, setFacets] = useState<Facets>({ sites: [], tags: [] });
  const [facetsError, setFacetsError] = useState<LoadError | null>(null);

  useEffect(() => {
    let live = true;
    setFacetsError(retrying);
    api
      .facets()
      .then((f) => {
        if (!live) return;
        setFacets(f);
        setFacetsError(null);
      })
      .catch((e: Error) => live && setFacetsError({ message: e.message, retrying: false, attempt: generation }));
    return () => {
      live = false;
    };
  }, [generation, pagesGone]);

  return { facets, facetsError };
}
