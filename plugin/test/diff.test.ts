import { describe, expect, it } from "vitest";
import { diffLines, hasChanges, merge3, mergeKeepingOurs } from "../src/linediff";

const ops = (a: string, b: string) => diffLines(a, b).map((l) => `${l.op[0]}:${l.text}`);

describe("diffLines", () => {
  it("marks equal text as unchanged", () => {
    expect(ops("a\nb\n", "a\nb\n")).toEqual(["e:a", "e:b"]);
    expect(hasChanges(diffLines("a\nb", "a\nb"))).toBe(false);
  });

  it("marks added lines", () => {
    expect(ops("a\nc", "a\nb\nc")).toEqual(["e:a", "a:b", "e:c"]);
  });

  it("marks removed lines", () => {
    expect(ops("a\nb\nc", "a\nc")).toEqual(["e:a", "r:b", "e:c"]);
  });

  it("shows a changed line as remove plus add", () => {
    expect(ops("a\nold\nc", "a\nnew\nc")).toEqual(["e:a", "r:old", "a:new", "e:c"]);
  });

  it("handles empty old text", () => {
    expect(ops("", "x\ny")).toEqual(["a:x", "a:y"]);
  });

  it("handles empty new text", () => {
    expect(ops("x\ny", "")).toEqual(["r:x", "r:y"]);
    expect(ops("", "")).toEqual([]);
  });

  it("treats CRLF and LF as the same line break", () => {
    expect(ops("a\r\nb\r\nc", "a\nB\nc")).toEqual(["e:a", "r:b", "a:B", "e:c"]);
    expect(hasChanges(diffLines("a\r\nb\r\n", "a\nb\n"))).toBe(false);
  });

  it("keeps emoji and non-BMP text intact", () => {
    expect(ops("😀 one\n𝒳 two\n", "😀 one\n𝒳 three 🎉\n")).toEqual(["e:😀 one", "r:𝒳 two", "a:𝒳 three 🎉"]);
  });

  it("diffs a file with unique lines past the surrogate range", () => {
    const lines = Array.from({ length: 60000 }, (_, i) => `line ${i}`);
    const changed = [...lines];
    changed[59000] = "changed";
    const out = diffLines(lines.join("\n"), changed.join("\n"));
    expect(out.filter((l) => l.op === "remove").map((l) => l.text)).toEqual(["line 59000"]);
    expect(out.filter((l) => l.op === "add").map((l) => l.text)).toEqual(["changed"]);
    expect(out.filter((l) => l.op === "equal").length).toBe(59999);
  });

  it("falls back to remove plus add when there are too many unique lines", () => {
    const n = 70000;
    const a = Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");
    const out = diffLines(a, a + "\nextra");
    expect(out.length).toBe(2 * n + 1);
    expect(out.filter((l) => l.op === "equal").length).toBe(0);
  });
});

describe("merge3", () => {
  it("merges disjoint hunks", () => {
    expect(merge3("a\nb\nc\n", "a\nb\nc\nd\n", "x\na\nb\nc\n")).toBe("x\na\nb\nc\nd\n");
  });

  it("merges identical hunks once", () => {
    expect(merge3("a\nb\nc\n", "a\nB\nc\n", "a\nB\nc\nd\n")).toBe("a\nB\nc\nd\n");
  });

  it("returns null for overlapping different hunks", () => {
    expect(merge3("a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n")).toBeNull();
  });

  it("handles an empty base", () => {
    expect(merge3("", "a\n", "a\n")).toBe("a\n");
    expect(merge3("", "a\n", "b\n")).toBeNull();
  });

  it("keeps edits on adjacent lines", () => {
    const base = "one\ntwo\nthree\n";
    expect(merge3(base, "one L\ntwo\nthree\n", "one\ntwo R\nthree\n")).toBe("one L\ntwo R\nthree\n");
    expect(mergeKeepingOurs(base, "one L\ntwo\nthree\n", "one\ntwo R\nthree\n")).toBe("one L\ntwo R\nthree\n");
  });
});
