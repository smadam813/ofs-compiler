import { expect, test } from "vitest";
import { formatDuration } from "../src/duration.js";

test.each([
  [0, "0s"],
  [-5000, "0s"],
  [5000, "5s"],
  [60_000, "1m 0s"],
  [59_999, "1m 0s"],
  [119_999, "2m 0s"],
  [65_000, "1m 5s"],
])("%d ms is %s", (ms, text) => expect(formatDuration(ms)).toBe(text));
