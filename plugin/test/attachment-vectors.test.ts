import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attachmentChange, renameChange } from "../src/attachment";

const { changes, renames } = JSON.parse(
  readFileSync(new URL("../../protocol/vectors/attachment.json", import.meta.url), "utf8"),
);

describe("attachment decisions", () => {
  for (const c of changes) it(c.name, () => expect(attachmentChange(c)).toBe(c.expected));
});

describe("rename decisions", () => {
  for (const c of renames) it(c.name, () => expect(renameChange(c)).toBe(c.expected));
});
