import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attachmentChange } from "../src/attachment";

const cases = JSON.parse(readFileSync(new URL("../../protocol/vectors/attachment.json", import.meta.url), "utf8"));

describe("attachment decisions", () => {
  for (const c of cases) it(c.name, () => expect(attachmentChange(c)).toBe(c.expected));
});
