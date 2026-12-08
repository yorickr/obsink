import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectReply, SERVER_MESSAGE_TYPES, type ServerReply } from "../src/messages";

const vectors = JSON.parse(readFileSync(new URL("../../protocol/vectors/frames.json", import.meta.url), "utf8"));

describe("server messages", () => {
  it("has the same tags as the shared vectors", () => {
    const tags = new Set<string>(vectors.server.map((frame: { t: string }) => frame.t));

    expect([...tags].sort()).toEqual(Object.keys(SERVER_MESSAGE_TYPES).sort());
  });

  it("expectReply returns the wanted reply and throws for the others", () => {
    const ack: ServerReply = { t: "ack", id: "1" };
    const error: ServerReply = { t: "error", id: "1", message: "bad type" };

    expect(expectReply(ack, "ack", "push failed")).toBe(ack);
    expect(() => expectReply(error, "ack", "push failed")).toThrow("bad type");
    expect(() => expectReply(ack, "audit", "audit pull failed")).toThrow("audit pull failed");
  });
});
