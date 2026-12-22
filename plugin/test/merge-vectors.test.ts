import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mergeChangedDuringWrite, mergeData, mergeDiskEdit, mergeIdLists } from "../src/merge";
import { contentEqual } from "../src/models";
import { fastHash } from "../src/util";

const vectors = JSON.parse(readFileSync(new URL("../../protocol/vectors/merge.json", import.meta.url), "utf8"));

/** A styleOnly case may differ in layout, but keeps the content and every comment. */
function same(c: any, got: string | null) {
  if (!c.styleOnly || got === null) return expect(got).toBe(c.expected);

  expect(contentEqual(c.format, got, c.expected), got).toBe(true);

  for (const comment of c.expected.match(/#.*/g) ?? []) expect(got).toContain(comment);
}

describe("merge decisions", () => {
  for (const c of vectors.diskEdit)
    it(`disk edit: ${c.name}`, () => {
      const lastHash = c.saved === null ? undefined : fastHash(c.saved);
      same(c, mergeDiskEdit(c.format, c.base ?? undefined, lastHash, c.disk, c.remote));
    });

  for (const c of vectors.duringWrite)
    it(`changed during a write: ${c.name}`, () => same(c, mergeChangedDuringWrite(c.format, c.read, c.disk, c.remote)));

  for (const c of vectors.data) it(`data: ${c.name}`, () => same(c, mergeData(c.format, c.remote, c.local)));

  for (const c of vectors.idLists) it(`id lists: ${c.name}`, () => same(c, mergeIdLists(c.remote, c.local)));
});
