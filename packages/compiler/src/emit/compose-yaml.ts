import { CONTROL_PORT, type ResolvedFactory } from "@ofsc/shared";
import YAML from "yaml";
import { runnersInUse } from "../target/compose-check.js";
import { slug } from "../target/names.js";

/** Renders compose.yaml: Postgres, the control service, and one build-only service per runner in use. */
export function renderComposeYaml(f: ResolvedFactory): string {
  const fac = slug(f.name);
  const networks = ["ofs"];
  const services: Record<string, unknown> = {
    postgres: {
      image: "postgres:17",
      volumes: ["pgdata:/var/lib/postgresql/data"],
      networks,
    },
    control: {
      build: { context: "./runtime" },
      ports: [`127.0.0.1:${CONTROL_PORT}:${CONTROL_PORT}`],
      env_file: [".env"],
      volumes: [
        "/var/run/docker.sock:/var/run/docker.sock",
        "./factory.resolved.json:/ofs/factory.resolved.json:ro",
        "./workers:/ofs/workers:ro",
      ],
      depends_on: ["postgres"],
      networks,
    },
  };
  for (const name of runnersInUse(f)) {
    const r = slug(name);
    services[`runner-${r}`] = {
      build: { context: `./runners/${r}` },
      image: `ofs-${fac}-runner-${r}`,
      profiles: ["runners"],
      networks,
    };
  }
  const doc = {
    name: `ofs-${fac}`,
    services,
    networks: { ofs: {} },
    volumes: { pgdata: {} },
  };
  return YAML.stringify(doc, { aliasDuplicateObjects: false });
}
