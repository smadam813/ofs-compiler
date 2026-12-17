const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** Milliseconds as text: `5s`, `1m, 5s`, `1h, 5m`, `1h`. Units that would be zero are left out, so an hour is `1h`, not `60m`. Days are not a unit: a day and more stay in hours (`25h`). Anything that is not above zero is `0s`. */
export function formatDuration(ms: number): string {
  if (!(ms > 0)) return "0s";
  const totalSeconds = Math.round(ms / SECOND);
  const hours = Math.floor(totalSeconds / (HOUR / SECOND));
  const minutes = Math.floor((totalSeconds % (HOUR / SECOND)) / (MINUTE / SECOND));
  const seconds = totalSeconds % (MINUTE / SECOND);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  if (parts.length === 0) return "0s";
  return parts.join(", ");
}
