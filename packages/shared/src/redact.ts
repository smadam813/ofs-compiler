/** Values shorter than this are not redacted: they would match ordinary text. */
export const MIN_REDACTED_LENGTH = 6;

/** Replaces the value of each named variable of env, when it has MIN_REDACTED_LENGTH characters or more, with ***. */
export function redactor(env: Record<string, string>, names: string[]): (text: string) => string {
  const values = [...new Set(names.map((n) => env[n]).filter((v): v is string => v !== undefined && v.length >= MIN_REDACTED_LENGTH))]
    .sort((a, b) => b.length - a.length);   // longest first, so a value inside another is not left half-shown
  return (text) => values.reduce((t, v) => t.split(v).join("***"), text);
}
