---
name: add-diagnostic
description: Add a new OFSnnn diagnostic (error or warning) to the ofsc compiler. Use when the compiler should reject or warn about something in a factory that it accepts today.
---

1. **Check that no existing code covers the rule.** Codes are stable and mean one rule each. Never renumber one, and never widen one to a different rule.

2. **Take the number after the highest one in its group.** Do not fill a gap: it may be a dropped code. List the codes in use:

   ```bash
   grep -rhoE 'OFS[0-9]{3}' packages/compiler/src | sort -u
   ```

   | Range | Meaning | Where it is raised |
   | --- | --- | --- |
   | 0xx | Loading, schemas, `extends`, `x-ofsc` | `src/load/`, `src/validate/` |
   | 1xx | Rules of the spec across files | `src/validate/` |
   | 200-249 | Errors: the Compose target cannot run this | `src/target/compose-check.ts` |
   | 250-299 | Warnings: valid, but the Compose target ignores it | `src/target/compose-check.ts` |
   | 3xx | Emitting | `src/emit/`, `src/compile.ts` |

3. **Raise it** with `diags.error(...)` or `diags.warn(...)`. Never throw.
   - Pass the file relative to the factory root, as the neighbouring checks do, and a JSON pointer in `path` when the problem is one value.
   - The message names the offending value and says what is allowed. It must never contain a secret's value.
   - Checks in `src/validate/` also run on trees that failed their schema, so skip values of the wrong type.
   - Report one problem once, not once per worker that inherits it.

4. **Add the spec section** to `SPEC_REFS` in `packages/compiler/src/diagnostics.ts` if the rule comes from the Open Factory Spec. Target and emit codes have none.

5. **Test it** in the test file for that stage (`validate-*.test.ts`, `target-compose.test.ts`, `emit*.test.ts`), usually as a new row in its table built with `writeTree`. Cover a factory that triggers the code and a similar one that does not.

6. **Check the factories that must stay clean.** `factory/` must give no errors or warnings. `valid-full` must give no errors, and `compile.test.ts` lists the exact warnings it gives (`cli.test.ts` checks their number). A new 25x warning for a feature belongs in that fixture and those tests. If a 2xx code changes what runs, warns or is refused, update that table in `docs/architecture.md`.

   ```bash
   npm run build && npm test && node packages/compiler/dist/cli.js check factory
   ```
