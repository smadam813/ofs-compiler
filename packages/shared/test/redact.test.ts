import { expect, test } from "vitest";
import { MIN_REDACTED_LENGTH, redactor } from "@ofsc/shared";

test("a secret value inside another is redacted whole: longest values are replaced first", () => {
  const env = { A: "outer-secret-value", B: "secret" };
  // names is deliberately in the wrong order: the sort must decide the sequence, not the input order.
  const redact = redactor(env, ["B", "A"]);
  expect(redact("outer-secret-value")).toBe("***");
  const out = redact("outer-secret-value and secret and outer-secret-value");
  expect(out).toBe("*** and *** and ***");
  // a naive replace in names order would leave "outer-***-value", half-shown.
  expect(out).not.toContain("outer");
  expect(out).not.toContain("value");
  expect(out).not.toContain("secret");
});

test("the six-character boundary: a value of exactly six is redacted, one of five is not", () => {
  // The rule is documented in docs/architecture.md, Security section: "Values shorter than six
  // characters are not, because they would match ordinary text."
  expect(MIN_REDACTED_LENGTH).toBe(6);
  const redact = redactor({ SIX: "abcdef", FIVE: "abcde" }, ["SIX", "FIVE"]);
  expect(redact("abcdef and abcde")).toBe("*** and abcde");
});

test("a value of six characters or more is replaced at every occurrence", () => {
  const redact = redactor({ TOKEN: "ghp_abcdef123456" }, ["TOKEN"]);
  expect(redact("ghp_abcdef123456, then ghp_abcdef123456, then ghp_abcdef123456")).toBe("***, then ***, then ***");
});

test("a name missing from env is skipped, and a value shared by two names is still redacted", () => {
  const redact = redactor({ A: "shared-value", B: "shared-value" }, ["MISSING", "A", "B"]);
  expect(redact("shared-value stays: MISSING")).toBe("*** stays: MISSING");
});
