// The hidden last line of every comment the factory posts. It posts with a person's account, so the
// author does not tell its comments apart. Whoever reads one must check that the author is that account.
export type ReplyKind = "answer" | "question";
export type Marker = { type: "reply"; factory: string; item: string; kind: ReplyKind } | { type: "notice"; factory: string };

export const ITEM_ID = /^(thread|review|comment)-[1-9][0-9]*$/;
const REPLY = /^<!-- ofs:reply factory=(\S+) item=(\S+) kind=(answer|question) -->$/;
const NOTICE = /^<!-- ofs:notice factory=(\S+) -->$/;

/** The text, a blank line, and the marker as the last line. */
export function withMarker(text: string, m: Marker): string {
  const factory = encodeURIComponent(m.factory);   // also keeps `>` out, which could end the HTML comment
  const marker = m.type === "reply" ? `<!-- ofs:reply factory=${factory} item=${m.item} kind=${m.kind} -->` : `<!-- ofs:notice factory=${factory} -->`;
  return `${text}\n\n${marker}`;
}

function parse(line: string): Marker | null {
  const reply = REPLY.exec(line);
  const name = reply?.[1] ?? NOTICE.exec(line)?.[1];
  if (name === undefined) return null;
  let factory: string;
  try {
    factory = decodeURIComponent(name);
  } catch {
    return null;   // withMarker never writes such a name
  }
  if (!reply) return { type: "notice", factory };
  return ITEM_ID.test(reply[2]!) ? { type: "reply", factory, item: reply[2]!, kind: reply[3] as ReplyKind } : null;
}

/** The marker, only when it is the whole last line, and the text before it. Blank lines after it are ignored. */
export function readMarker(body: string): { text: string; marker: Marker } | null {
  const trimmed = body.trimEnd();
  const at = trimmed.lastIndexOf("\n") + 1;
  const marker = parse(trimmed.slice(at));
  return marker && { text: trimmed.slice(0, at).replace(/(\r?\n){1,2}$/, ""), marker };
}
