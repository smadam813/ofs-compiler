const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Milliseconds as text: `5s`, `1m 5s`, `1m`. Zero seconds are left out. Anything that is not above zero is `0s`. */
export function formatDuration(ms: number): string {
  if (!(ms > 0)) return "0s";
  const totalSeconds = Math.round(ms / SECOND);
  const minutes = Math.floor(totalSeconds / (MINUTE / SECOND));
  const seconds = totalSeconds % (MINUTE / SECOND);
  if (minutes === 0) return `${seconds}s`;
  if (seconds === 0) return `${minutes}m`;
  return `${minutes}m ${seconds}s`;
}
