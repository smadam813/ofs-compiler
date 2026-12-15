export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A non-empty string. */
export const str = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Sets `obj[key]` as an own enumerable property, so a user-chosen key such as `__proto__` is kept rather than changing the prototype. */
export function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}
