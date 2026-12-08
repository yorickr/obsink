import { describe, expect, it } from "vitest";
import { retryDelayMs } from "../src/transport";

describe("reconnect delay", () => {
  it("doubles from 500 ms up to 30 s", () => {
    expect(retryDelayMs(0)).toBe(500);
    expect(retryDelayMs(1)).toBe(1000);
    expect(retryDelayMs(6)).toBe(30000);
    expect(retryDelayMs(20)).toBe(30000);
  });
});
