import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { remoteDelete } from "../src/remote-delete";

const cases = JSON.parse(readFileSync(new URL("../../protocol/vectors/remote-delete.json", import.meta.url), "utf8"));

describe("remote delete decisions", () => {
  for (const c of cases) it(c.name, () => expect(remoteDelete(c)).toBe(c.expected));
});
