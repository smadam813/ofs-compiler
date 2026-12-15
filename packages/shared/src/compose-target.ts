/** Compose-specific facts the runtime needs, emitted as compose.target.json. */
export interface ComposeTarget {
  target: "compose";
  project: string; // "ofs-<factory slug>"
  network: string; // the network sandboxes join; same value as project
  controlUrl: string; // "ws://control:7879"
  runnerImages: Record<string, string>; // runner name (not slug) -> image name
}
