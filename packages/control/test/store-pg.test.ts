import { randomBytes } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { PgStore } from "../src/store/pg.js";
import { storeContract } from "./store-contract.js";

const url = process.env.OFS_TEST_DATABASE_URL;

/** Every store gets its own schema, dropped when the store is closed. */
const freshStore = async (): Promise<PgStore> => {
  const schema = `ofs_t_${randomBytes(6).toString("hex")}`;
  const store = await PgStore.connect(url!, { schema, dropSchemaOnClose: true });
  await store.migrate();
  return store;
};

test("an error from an idle pool connection is written to stderr as one line and does not throw", async () => {
  // A pool is created without connecting, so this needs no database.
  const store = await PgStore.connect("postgres://nobody:secret@127.0.0.1:1/none");
  const pool = (store as unknown as { pool: { emit(event: string, e: Error): boolean } }).pool;
  const written: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
  try {
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
  } finally {
    spy.mockRestore();
    await store.close();
  }
  expect(written).toHaveLength(1);
  expect(written[0]).toMatch(/terminating connection due to administrator command\n$/);
  expect(written[0]!.split("\n")).toHaveLength(2);
});

describe.skipIf(!url)("PgStore", () => {
  storeContract("PgStore", freshStore);

  test("migrate twice leaves one row per migration", async () => {
    const schema = `ofs_t_${randomBytes(6).toString("hex")}`;
    const store = await PgStore.connect(url!, { schema, dropSchemaOnClose: true });
    try {
      await store.migrate();
      await store.migrate();
      await Promise.all([store.migrate(), store.migrate()]);
      const rows = await (store as unknown as { pool: { query(q: string): Promise<{ rows: { version: number }[] }> } }).pool.query(
        "select version from schema_migrations order by version",
      );
      expect(rows.rows.map((r) => r.version)).toEqual([1, 2, 3, 4]);
    } finally {
      await store.close();
    }
  });

  test("getOrCreateRun called twice at once creates one run", async () => {
    const store = await freshStore();
    try {
      const t = await store.createTask("p");
      const [a, b] = await Promise.all([
        store.getOrCreateRun(t.id, "", "dev", () => "tok-a"),
        store.getOrCreateRun(t.id, "", "dev", () => "tok-b"),
      ]);
      expect(a.id).toBe(b.id);
      expect(a.token).toBe(b.token);
      expect(await store.listRuns(t.id)).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  test("createVisit and appendEvent called at once number without gaps or repeats", async () => {
    const store = await freshStore();
    try {
      const t = await store.createTask("p");
      const visits = await Promise.all([1, 2, 3, 4].map(() => store.createVisit(t.id, "", "pick")));
      expect(visits.map((v) => v.n).sort()).toEqual([1, 2, 3, 4]);
      const events = await Promise.all([1, 2, 3, 4].map(() => store.appendEvent(t.id, "note", {})));
      expect(events.map((e) => e.seq).sort()).toEqual([1, 2, 3, 4]);
    } finally {
      await store.close();
    }
  });
});
