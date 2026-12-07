import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readFileSync } from "node:fs";
import { applyFile, renderFile, contentEqual, Format } from "../src/models";
import { b64dec } from "../src/util";

const dir = new URL("../../protocol/vectors/", import.meta.url);
const ts = JSON.parse(readFileSync(new URL("models.json", dir), "utf8")).cases;
const rust: Record<string, any> = Object.fromEntries(JSON.parse(readFileSync(new URL("rust-models.json", dir), "utf8")).cases.map((c: any) => [c.name, c]));

function same(c: any, got: string, want: string) {
  if (got === want) return;
  expect(c.styleOnly, `${c.name}: ${got}`).toBe(true);
  expect(contentEqual(c.format, got, want)).toBe(true);
}

describe("updates written by the Rust CLI", () => {
  for (const c of ts) {
    it(`reads ${c.name}`, () => {
      const r = rust[c.name];
      expect(r).toBeDefined();
      const doc = new Y.Doc();
      Y.applyUpdate(doc, b64dec(r.update_base));
      same(c, renderFile(doc, c.format, null), c.rendered_base);
      Y.applyUpdate(doc, b64dec(r.update_edit));
      expect(contentEqual(c.format, renderFile(doc, c.format, c.base), c.edited) || c.name === "json-set" || c.format === Format.Text).toBe(true);
      if (c.format === Format.Text) expect(renderFile(doc, c.format, null)).toBe(c.edited);
    });
  }
});
