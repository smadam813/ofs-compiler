const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Milliseconds as text: `5s`, `1m 5s`. Anything that is not above zero is `0s`. */
export function formatDuration(ms: number): string {
  if (!(ms > 0)) return "0s";
  const seconds = Math.round((ms % MINUTE) / SECOND);
  if (ms < MINUTE) return `${seconds}s`;
  return `${Math.floor(ms / MINUTE)}m ${seconds}s`;
}
