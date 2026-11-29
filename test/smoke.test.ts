import { describe, expect, it } from "vitest";
import { call, jsonCall } from "./helpers";

describe("smoke", () => {
  it("reports health", async () => {
    const { status, body } = await jsonCall<{ ok: boolean }>("/healthz");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("requires auth for console endpoints", async () => {
    const response = await call("/api/keys");
    expect(response.status).toBe(401);
  });
});
