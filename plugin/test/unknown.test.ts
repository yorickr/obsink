import { describe, expect, it } from "vitest";
import { UnknownSeen } from "../src/unknown";

describe("UnknownSeen", () => {
  it("reports each set of values once", () => {
    const seen = new UnknownSeen();
    const message = seen.note("file type", "f1", "folder");
    for (const part of ["file type", "f1", "folder"]) expect(message).toContain(part);

    expect(seen.note("file type", "f1", "folder")).toBeNull();
    expect(seen.note("file type", "f1", "socket")).not.toBeNull();
  });
});
