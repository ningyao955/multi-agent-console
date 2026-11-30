"use client";

import { useEffect, useState } from "react";

/** Desktop-first. The first paint matches SSR, then follows the viewport. */
export function useMinWidth(px: number) {
  const [matches, setMatches] = useState(true);

  useEffect(() => {
    const query = window.matchMedia(`(min-width: ${px}px)`);
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [px]);

  return matches;
}
