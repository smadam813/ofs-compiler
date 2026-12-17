import { expect, test } from "vitest";
import { formatDuration } from "../src/duration.js";

test.each([
  [0, "0s"],
  [-5000, "0s"],
  [500, "1s"],
  [5000, "5s"],
  [60_000, "1m"],
  [59_999, "1m"],
  [119_999, "2m"],
  [65_000, "1m, 5s"],
  [200, "0s"],
  [3_600_000, "1h"],
  [3_599_999, "1h"],
  [3_630_000, "1h, 30s"],
  [3_660_000, "1h, 1m"],
  [3_661_000, "1h, 1m, 1s"],
  [7_200_000, "2h"],
  [90_061_000, "25h, 1m, 1s"],
])("%d ms is %s", (ms, text) => expect(formatDuration(ms)).toBe(text));
