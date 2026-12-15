import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ResolvedScope } from "@ofsc/shared";
import { createApi } from "../src/api.js";
import { Engine } from "../src/engine/engine.js";
import { MemoryStore } from "../src/store/memory.js";
import { ObservedStore } from "../src/store/observed.js";
import { leaf } from "./fakes.js";
import { scope, setup } from "./walker-env.js";

const review = { name: "review", prompt: "Is it good?", outputs: "a verdict" };
/** a (gate "review") -> end */
export const GATED = scope("foreman", "a", [leaf("a", "foreman", "end", { gates: [review] })]);
export const SIMPLE = scope("foreman", "a", [leaf("a", "foreman", "end")]);

/** An engine over a MemoryStore with the API listening on port 0. Call close() in afterEach. */
export async function apiEnv(blueprint: ResolvedScope = SIMPLE) {
  const store = new ObservedStore(new MemoryStore());
  const e = setup(blueprint, [], store);
  const engine = new Engine(e.deps);
  const server: Server = createApi(engine, store);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { ...e, store, engine, server, baseUrl, close };
}
