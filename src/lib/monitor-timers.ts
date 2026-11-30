import { parseCheckInterval } from "./domain/project";

export interface TimerProject {
  id: string;
  checkInterval: string;
}

/**
 * Registers one interval per project. The returned function is the effect cleanup:
 * call it on unmount, or when the schedule changes, to clear every timer.
 */
export function registerMonitorTimers(
  projects: TimerProject[],
  onTick: (projectId: string) => void,
  setTimer: (callback: () => void, ms: number) => number = (callback, ms) =>
    window.setInterval(callback, ms) as unknown as number,
  clearTimer: (id: number) => void = (id) => window.clearInterval(id),
): () => void {
  const ids = projects.map((project) =>
    setTimer(() => onTick(project.id), parseCheckInterval(project.checkInterval)),
  );
  return () => {
    for (const id of ids) clearTimer(id);
  };
}
