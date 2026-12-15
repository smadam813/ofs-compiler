/** Lowercase; each run of characters outside [a-z0-9_-] becomes "-"; leading and trailing "-" trimmed. */
export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}
