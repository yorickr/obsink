import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import * as YAML from "yaml";
import { applyFile, contentEqual, jsonEqual, mapToObject, renderFile, splitNote, REMOTE, Format } from "../src/models";
import { mergeDataEdit } from "../src/merge";
import { normalizePath, foldPath, compileAllowlist } from "../src/paths";
import { readFileSync } from "node:fs";

function fork(src: Y.Doc): Y.Doc {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(src));
  return d;
}

function sync(a: Y.Doc, b: Y.Doc): void {
  const ua = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const ub = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, ua, REMOTE);
  Y.applyUpdate(a, ub, REMOTE);
}

function merge(format: Format, base: string, a: string, b: string): string {
  const d0 = new Y.Doc();
  applyFile(d0, format, base);
  const da = fork(d0);
  const db = fork(d0);
  applyFile(da, format, a);
  applyFile(db, format, b);
  sync(da, db);
  const ra = renderFile(da, format, base);
  const rb = renderFile(db, format, base);
  expect(ra).toBe(rb);
  return ra;
}

describe("note body", () => {
  it("merges concurrent edits at character level", () => {
    expect(merge(Format.Markdown, "hello world", "hello brave world", "hello world!")).toBe("hello brave world!");
  });

  it("merges edits on separate lines", () => {
    expect(merge(Format.Markdown, "a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")).toBe("A\nb\nC\n");
  });

  it("applies external edits as small ops, not a rewrite", () => {
    const d = new Y.Doc();
    const text = "word ".repeat(400);
    applyFile(d, Format.Markdown, text);
    const before = Y.encodeStateVector(d);
    const next = text.replace("word word", "word 2");
    applyFile(d, Format.Markdown, next);
    const diff = Y.encodeStateAsUpdate(d, before);
    expect(diff.length).toBeLessThan(60);
    expect(renderFile(d, Format.Markdown, null)).toBe(next);
  });

  it("keeps a concurrent remote edit when an external edit touches another place", () => {
    const base = "first line\nsecond line\nthird line\n";
    const out = merge(
      Format.Markdown,
      base,
      "FIRST line\nsecond line\nthird line\n",
      "first line\nsecond line\nthird LINE\n",
    );
    expect(out).toBe("FIRST line\nsecond line\nthird LINE\n");
  });
});

describe("frontmatter map", () => {
  const base = "---\ntitle: A\ntags:\n  - x\nstatus: draft\n---\nbody\n";

  it("keeps changes to different properties from both sides", () => {
    const out = merge(
      Format.Markdown,
      base,
      base.replace("title: A", "title: B"),
      base.replace("status: draft", "status: done"),
    );
    const s = splitNote(out);
    expect(s.fm).toEqual({ title: "B", tags: ["x"], status: "done" });
    expect(s.body).toBe("body\n");
  });

  it("resolves the same property to one value on both sides", () => {
    const out = merge(
      Format.Markdown,
      base,
      base.replace("title: A", "title: B"),
      base.replace("title: A", "title: C"),
    );
    expect(["B", "C"]).toContain(splitNote(out).fm!.title);
  });

  it("merges a frontmatter edit with a body edit", () => {
    const out = merge(Format.Markdown, base, base.replace("draft", "done"), base.replace("body", "body text"));
    expect(out).toContain("status: done");
    expect(out.endsWith("body text\n")).toBe(true);
  });

  it("preserves yaml comments and formatting for untouched keys", () => {
    const withComment = "---\n# note\ntitle: A   # inline\nstatus: draft\n---\nx";
    const d = new Y.Doc();
    applyFile(d, Format.Markdown, withComment);
    expect(renderFile(d, Format.Markdown, withComment)).toBe(withComment);
    d.getMap("fm").set("status", "done");
    expect(renderFile(d, Format.Markdown, withComment)).toBe("---\n# note\ntitle: A # inline\nstatus: done\n---\nx");
  });

  it("keeps the original property order on a device that has no local copy", () => {
    const text = "---\nzeta: 1\nalpha: 2\nmid: 3\n---\nbody";
    const src = new Y.Doc();
    applyFile(src, Format.Markdown, text);
    const fresh = fork(src);
    expect(renderFile(fresh, Format.Markdown, null)).toBe(text);
  });

  it("removes the block when all properties are deleted", () => {
    const d = new Y.Doc();
    applyFile(d, Format.Markdown, base);
    applyFile(d, Format.Markdown, "body\n");
    expect(renderFile(d, Format.Markdown, base)).toBe("body\n");
  });

  it("does not apply a note with invalid yaml", () => {
    const bad = "---\na: [unclosed\n---\ntext";
    expect(splitNote(bad).fm).toBeNull();
    const d = new Y.Doc();
    expect(applyFile(d, Format.Markdown, bad)).toBe(false);
    expect(d.getText("body").toString()).toBe("");
  });
});

describe("canvas", () => {
  const canvas = (nodes: object[], edges: object[] = []) => JSON.stringify({ nodes, edges });
  const n = (id: string, x: number, text = id) => ({ id, type: "text", text, x, y: 0, width: 100, height: 50 });

  it("keeps nodes added on both sides", () => {
    const base = canvas([n("a", 0)]);
    const out = JSON.parse(
      merge(Format.Canvas, base, canvas([n("a", 0), n("b", 10)]), canvas([n("a", 0), n("c", 20)])),
    );
    expect(out.nodes.map((x: any) => x.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("merges a move and a text edit of the same node", () => {
    const base = canvas([n("a", 0, "old")]);
    const out = JSON.parse(merge(Format.Canvas, base, canvas([n("a", 99, "old")]), canvas([n("a", 0, "new")])));
    expect(out.nodes[0].x).toBe(99);
    expect(out.nodes[0].text).toBe("new");
  });

  it("applies edge additions and node deletes", () => {
    const base = canvas([n("a", 0), n("b", 1)]);
    const edge = { id: "e1", fromNode: "a", toNode: "b" };
    const out = JSON.parse(merge(Format.Canvas, base, canvas([n("a", 0)]), canvas([n("a", 0), n("b", 1)], [edge])));
    expect(out.nodes.map((x: any) => x.id)).toEqual(["a"]);
    expect(out.edges).toEqual([edge]);
  });

  it("is semantically stable across render", () => {
    const base = canvas([n("a", 0), n("b", 5)], [{ id: "e", fromNode: "a", toNode: "b" }]);
    const d = new Y.Doc();
    applyFile(d, Format.Canvas, base);
    expect(contentEqual(Format.Canvas, renderFile(d, Format.Canvas, base), base)).toBe(true);
  });

  it("rejects invalid json without touching the doc", () => {
    const d = new Y.Doc();
    expect(applyFile(d, Format.Canvas, "{ nope")).toBe(false);
  });
});

describe("json and yaml key-level maps", () => {
  it("merges different keys in json", () => {
    const base = '{\n  "a": 1,\n  "b": 2\n}\n';
    const out = JSON.parse(merge(Format.Json, base, '{\n  "a": 10,\n  "b": 2\n}\n', '{\n  "a": 1,\n  "b": 20\n}\n'));
    expect(out).toEqual({ a: 10, b: 20 });
  });

  it("merges nested keys", () => {
    const base = '{"x":{"p":1,"q":1}}';
    const out = JSON.parse(merge(Format.Json, base, '{"x":{"p":2,"q":1}}', '{"x":{"p":1,"q":3}}'));
    expect(out).toEqual({ x: { p: 2, q: 3 } });
  });

  it("keeps indentation and key order", () => {
    const base = '{\n\t"z": 1,\n\t"a": 2\n}\n';
    const d = new Y.Doc();
    applyFile(d, Format.Json, base);
    expect(renderFile(d, Format.Json, base)).toBe(base);
  });

  it("merges a root string array as a set", () => {
    const base = '["a","b"]';
    const out = JSON.parse(merge(Format.Json, base, '["a","b","c"]', '["a"]'));
    expect(out).toEqual(["a", "c"]);
  });

  it("merges yaml keys and keeps comments", () => {
    const base = "# base\nfilters:\n  and: []\nname: x\n";
    const out = merge(Format.Yaml, base, base.replace("name: x", "name: y"), base.replace("and: []", "and: [a]"));
    expect(out).toContain("# base");
    expect(out).toContain("name: y");
    expect(contentEqual(Format.Yaml, out, "# base\nfilters:\n  and: [a]\nname: y\n")).toBe(true);
  });

  it("renders a deleted key as removed", () => {
    const d = new Y.Doc();
    applyFile(d, Format.Json, '{"a":1,"b":2}');
    applyFile(d, Format.Json, '{"a":1}');
    expect(mapToObject(d.getMap("root"))).toEqual({ a: 1 });
  });

  it("keeps a remote key change when a stale disk edit of other keys is applied", () => {
    const base = '{\n  "a": 1\n}\n';
    const d0 = new Y.Doc();
    applyFile(d0, Format.Json, base);
    const a = fork(d0);
    const b = fork(d0);
    applyFile(b, Format.Json, '{\n  "a": 5,\n  "b": 2\n}\n');
    sync(a, b);
    const merged = mergeDataEdit(Format.Json, base, '{\n  "a": 1,\n  "c": 3\n}\n', renderFile(a, Format.Json, base));
    applyFile(a, Format.Json, merged!);
    expect(mapToObject(a.getMap("root"))).toEqual({ a: 5, b: 2, c: 3 });
  });

  it("applies a disk edit with no remote change, including a removed key", () => {
    const base = '{"a":1,"b":2}';
    expect(JSON.parse(mergeDataEdit(Format.Json, base, '{"a":1,"c":3}', base)!)).toEqual({ a: 1, c: 3 });
  });

  it("keeps yaml comments", () => {
    const merged = mergeDataEdit(Format.Yaml, "a: 1\n", "# note\na: 1\nc: 3\n", "a: 5\n")!;
    expect(merged).toContain("# note");
    expect(YAML.parse(merged)).toEqual({ a: 5, c: 3 });
  });

  it("applies a nested key edit and a removed key in yaml", () => {
    const base = "n:\n  x: 1\n  y: 2\ngone: true\n";
    const merged = mergeDataEdit(Format.Yaml, base, "n:\n  x: 3\n  y: 2\n", base);
    expect(YAML.parse(merged!)).toEqual({ n: { x: 3, y: 2 } });
  });
});

describe("text format", () => {
  it("merges css as text", () => {
    expect(merge(Format.Text, "a{}\nb{}\n", "A{}\nb{}\n", "a{}\nB{}\n")).toBe("A{}\nB{}\n");
  });
});

describe("path vectors", () => {
  const v = JSON.parse(readFileSync(new URL("../../protocol/vectors/paths.json", import.meta.url), "utf8"));
  it("normalizes", () => {
    for (const c of v.normalize) expect(normalizePath(c.in)).toBe(c.out);
  });
  it("rejects invalid", () => {
    for (const p of v.invalid) expect(() => normalizePath(p)).toThrow();
  });
  it("matches allowlist", () => {
    for (const c of v.allowlist) expect(compileAllowlist(c.patterns).matches(c.path), JSON.stringify(c)).toBe(c.match);
  });
  it("rejects invalid allowlist", () => {
    for (const p of v.invalid_allowlist) expect(() => compileAllowlist([p]), p).toThrow();
  });
  it("folds", () => {
    for (const c of v.fold) expect(foldPath(c.in)).toBe(c.out);
  });
});

describe("same value", () => {
  it("same_value_writes_nothing", () => {
    const d = new Y.Doc();
    applyFile(d, Format.Json, '{"x":"y","n":{"a":[1]}}');
    const before = Y.decodeStateVector(Y.encodeStateVector(d));
    applyFile(d, Format.Json, '{"n":{"a":[1]},"x":"y"}');
    expect(Y.decodeStateVector(Y.encodeStateVector(d))).toEqual(before);
  });
  it("concurrent_same_value_is_noop", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    applyFile(a, Format.Json, '{"x":"y"}');
    applyFile(b, Format.Json, '{"x":"y"}');
    sync(a, b);
    expect(mapToObject(a.getMap("root"))).toEqual({ x: "y" });
    expect(Y.decodeStateVector(Y.encodeStateVector(a))).toEqual(Y.decodeStateVector(Y.encodeStateVector(b)));
    expect(renderFile(a, Format.Json, null)).toBe(renderFile(b, Format.Json, null));
  });
  it("jsonEqual ignores key order, not array order", () => {
    expect(jsonEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
  });
});

describe("invalid frontmatter", () => {
  function fork(src: Y.Doc): Y.Doc {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(src));
    return d;
  }

  function sync(a: Y.Doc, b: Y.Doc): void {
    const ua = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
    const ub = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
    Y.applyUpdate(b, ua, REMOTE);
    Y.applyUpdate(a, ub, REMOTE);
  }

  it("keeps the synced keys when a device saves invalid frontmatter", () => {
    const base = new Y.Doc();
    applyFile(base, Format.Markdown, "---\nstatus: draft\ntags: [a]\n---\nbody\n");
    const a = fork(base);
    const b = fork(base);
    expect(applyFile(b, Format.Markdown, "---\nstatus: draft\ntags: [x\n---\nbody\n")).toBe(false);
    sync(a, b);
    expect(mapToObject(a.getMap("fm")).status).toBe("draft");
  });

  it("applies the note again once the frontmatter parses", () => {
    const doc = new Y.Doc();
    applyFile(doc, Format.Markdown, "---\nstatus: draft\ntags: [a]\n---\nbody\n");
    applyFile(doc, Format.Markdown, "---\nstatus: draft\ntags: [x\n---\nbody\n");
    expect(applyFile(doc, Format.Markdown, "---\nstatus: done\n---\nbody\n")).toBe(true);
    expect(mapToObject(doc.getMap("fm"))).toEqual({ status: "done" });
  });
});
