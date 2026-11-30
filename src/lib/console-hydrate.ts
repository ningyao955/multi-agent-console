export type ConsoleHydrationPhase = "boot" | "hydrated";

/** Persist is allowed only after the hydrate update has been committed. */
export function mayPersistConsole(phase: ConsoleHydrationPhase): boolean {
  return phase === "hydrated";
}

/**
 * Read storage and dispatch hydrate, then scan.
 * `afterDispatch` runs only after those dispatches. It must not mark persist ready
 * in a way the current render can see: the phase stays "boot" until React commits.
 */
export function loadConsoleEffect<T>(input: {
  load: () => T | null;
  dispatch: (action: { type: "hydrate"; snapshot: T } | { type: "scan-all-quiet" }) => void;
  afterDispatch: () => void;
}): void {
  const snapshot = input.load();
  if (snapshot) input.dispatch({ type: "hydrate", snapshot });
  input.dispatch({ type: "scan-all-quiet" });
  input.afterDispatch();
}
