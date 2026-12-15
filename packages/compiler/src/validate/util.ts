export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A non-empty string. */
export const str = (v: unknown): v is string => typeof v === "string" && v !== "";
