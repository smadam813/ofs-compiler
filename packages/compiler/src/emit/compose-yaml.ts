import { AGENT_PORT, COMPOSE_TARGET_FILE, FACTORY_DIR, type ComposeTarget, type ResolvedFactory } from "@ofsc/shared";
import YAML from "yaml";
import { runnersInUse } from "../target/compose-check.js";
import { slug } from "../target/names.js";

/** The network name sandboxes join; also the Compose project name. */
export const composeProject = (f: ResolvedFactory): string => `ofs-${slug(f.name)}`;

/** The image name of a runner. */
export const runnerImage = (f: ResolvedFactory, runner: string): string => `ofs-${slug(f.name)}-runner-${slug(runner)}`;

/** Renders compose.yaml: Postgres on an internal network, the control service on both networks, and one build-only service per runner in use. */
export function renderComposeYaml(f: ResolvedFactory): string {
  const services: Record<string, unknown> = {
    postgres: {
      image: "postgres:17",
      environment: { POSTGRES_USER: "ofs", POSTGRES_PASSWORD: "ofs", POSTGRES_DB: "ofs" },
      healthcheck: { test: ["CMD-SHELL", "pg_isready -U ofs -d ofs"], interval: "5s", timeout: "5s", retries: 10 },
      volumes: ["pgdata:/var/lib/postgresql/data"],
      networks: ["db"],
    },
    control: {
      build: { context: "./runtime" },
      env_file: [".env"],
      environment: { OFS_DATABASE_URL: "postgres://ofs:ofs@postgres:5432/ofs", OFS_FACTORY_DIR: FACTORY_DIR },
      volumes: [
        "/var/run/docker.sock:/var/run/docker.sock",
        `./factory.resolved.json:${FACTORY_DIR}/factory.resolved.json:ro`,
        `./workers:${FACTORY_DIR}/workers:ro`,
        `./${COMPOSE_TARGET_FILE}:${FACTORY_DIR}/${COMPOSE_TARGET_FILE}:ro`,
      ],
      healthcheck: { test: ["CMD", "ofs-ctl", "status"], interval: "2s", timeout: "5s", retries: 30 },
      depends_on: { postgres: { condition: "service_healthy" } },
      restart: "unless-stopped",
      networks: ["ofs", "db"],
    },
  };
  for (const name of runnersInUse(f)) {
    const r = slug(name);
    services[`runner-${r}`] = {
      build: { context: `./runners/${r}`, additional_contexts: { runtime: "./runtime" } },
      image: runnerImage(f, name),
      profiles: ["runners"],
      networks: ["ofs"],
    };
  }
  const doc = {
    name: composeProject(f),
    services,
    networks: { ofs: { name: composeProject(f) }, db: { internal: true } },
    volumes: { pgdata: {} },
  };
  return YAML.stringify(doc, { aliasDuplicateObjects: false });
}

/** The Compose-specific facts the runtime reads from compose.target.json. */
export function renderComposeTarget(f: ResolvedFactory): ComposeTarget {
  const runnerImages: Record<string, string> = {};
  for (const name of runnersInUse(f)) runnerImages[name] = runnerImage(f, name);
  return { target: "compose", project: composeProject(f), network: composeProject(f), controlUrl: `ws://control:${AGENT_PORT}`, runnerImages };
}
