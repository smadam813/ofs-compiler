import { describe, expect, test } from "vitest";
import { ITEM_ID, readMarker, withMarker, type Marker } from "../src/feedback-marker.js";

const factory = "a b/--> c";
const reply: Marker = { type: "reply", factory, item: "thread-5", kind: "question" };
const line = "<!-- ofs:reply factory=f item=thread-5 kind=answer -->";
const read = { text: "Done.", marker: { type: "reply", factory: "f", item: "thread-5", kind: "answer" } };

describe("the feedback marker", () => {
  test.each<Marker>([reply, { type: "notice", factory }])("a $type can be read back", (marker) => {
    const body = withMarker("One.\n\nTwo.", marker);
    expect(readMarker(body)).toEqual({ text: "One.\n\nTwo.", marker });
    expect(body.split("-->")).toHaveLength(2);   // the name cannot end the HTML comment early
  });
  test("it is the last line, after a blank one", () => {
    expect(withMarker("Done.", { type: "reply", factory: "f", item: "thread-5", kind: "answer" })).toBe(`Done.\n\n${line}`);
    expect(withMarker("Stopped.", { type: "notice", factory: "a b" })).toBe("Stopped.\n\n<!-- ofs:notice factory=a%20b -->");
  });
  test.each([`Done.\n\n${line}\n\n`, `Done.\r\n\r\n${line}\r\n`, `Done.\r\n\r\n${line}\r\n\r\n`])("blank lines and \\r\\n are accepted: %j", (body) => {
    expect(readMarker(body)).toEqual(read);
  });
  test("only the last of two markers counts, and the first stays in the text", () => {
    expect(readMarker(withMarker(`Done.\n\n${line}`, reply))).toEqual({ text: `Done.\n\n${line}`, marker: reply });
  });
  test.each([
    ["text after it", `Done.\n\n${line}\nBut why?`],
    ["a quoted line", `> Done.\n>\n> ${line}`],
    ["text before it on the line", `Done. ${line}`],
    ["an item that is not an id", "<!-- ofs:reply factory=f item=thread-0 kind=answer -->"],
    ["an unknown kind", "<!-- ofs:reply factory=f item=thread-5 kind=maybe -->"],
    ["a name that cannot be decoded", "<!-- ofs:notice factory=%zz -->"],
    ["no marker", "Done."],
    ["nothing", ""],
  ])("null for %s", (_, body) => {
    expect(readMarker(body)).toBeNull();
  });
  test("item ids", () => {
    for (const id of ["thread-1", "review-20", "comment-345"]) expect(id).toMatch(ITEM_ID);
    for (const id of ["thread-", "thread-01", "issue-1", "thread-1 ", "a-thread-1"]) expect(id).not.toMatch(ITEM_ID);
  });
});
