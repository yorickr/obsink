import { describe, expect, it } from "vitest";
import { AUTH_KEY, META, PREFIX, dbName, folderNamespace, unprefix } from "../src/keys";

describe("storage keys", () => {
  it("keeps the stored values", () => {
    expect(PREFIX).toEqual({
      INDEX: "index:",
      CURSOR: "cur:",
      LAST_HASH: "lh:",
      STAT: "st:",
      SEEN: "sn:",
      PENDING_INDEX: "pidx:",
      STATE_VECTOR: "sv:",
      DIRTY: "dirty:",
      CONFLICT: "conflict:",
      FAILED: "fail:",
      BLOB_STATE: "bs:",
      BLOB_PENDING: "bup:",
      SNAPSHOT: "snap:",
      BASE: "base:",
      MANIFEST_VERSION: "mv:",
      PREV_REV: "prev:",
    });
    expect(META).toEqual({
      ENROLLED_AT: "meta:enrolledAt",
      INDEX_REV: "meta:indexRev",
      EPOCH: "meta:epoch",
      MIGRATED: "meta:migrated",
    });
    expect(AUTH_KEY).toBe("auth:key");
    expect(dbName("v1")).toBe("obsink:v1");
    expect(unprefix("index:a", PREFIX.INDEX)).toBe("a");
  });

  it("names the local store by vault ID and folder path", async () => {
    expect(await folderNamespace("v1", undefined)).toBe("v1");
    expect(await folderNamespace("v1", "/a")).toMatch(/^v1-[0-9a-f]{16}$/);
    expect(await folderNamespace("v1", "/a")).toBe(await folderNamespace("v1", "/a"));
    expect(await folderNamespace("v1", "/a")).not.toBe(await folderNamespace("v1", "/b"));
  });
});
