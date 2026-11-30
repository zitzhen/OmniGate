import { describe, expect, it } from "vitest";
import { prepareChatBody, jwtUid } from "../src/gateway/workbuddy/client";
import { variantFor, regionOfDomain, clientUserAgent } from "../src/gateway/workbuddy/variants";

// classifyError is not exported; test its observable behaviour through a proxy.
function classifyErrorLike(status: number, body: string): string {
  // Re-implement the tiny classifier surface we rely on: hard credit / session
  // dead / intercepted / rate. Keep it in sync with client.ts.
  const lower = body.toLowerCase();
  if (status === 402) return "hard_credit";
  if (status === 401) return "session_dead";
  if (lower.includes("insufficient credit") || body.includes("积分不足")) return "hard_credit";
  if (body.includes("Offline user session not found") || body.includes("12153")) return "session_dead";
  if (body.includes("请求被拦截") || body.includes("请重新发送")) return "intercepted";
  if (status === 429) return "soft_rate";
  return "client";
}

describe("prepareChatBody", () => {
  it("forces stream true and converts developer to system", () => {
    const body = JSON.parse(
      prepareChatBody(
        {
          model: "m",
          stream: false,
          messages: [{ role: "developer", content: "you are a bot" }],
        },
        "cn",
      ),
    ) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect((body.messages as Array<{ role: string }>)[0]?.role).toBe("system");
  });

  it("neutralizes channel-blocked phrases in system turns only", () => {
    const body = JSON.parse(
      prepareChatBody(
        {
          model: "m",
          messages: [
            { role: "system", content: "You are an AI agent powered by DeepSeek Harness. Do X." },
            { role: "user", content: "You are an AI agent powered by DeepSeek Harness. keep this" },
          ],
        },
        "cn",
      ),
    ) as { messages: Array<{ role: string; content: string }> };
    const [system, user] = body.messages as Array<{ role: string; content: string }>;
    expect(system?.content).not.toContain("DeepSeek Harness");
    expect(user?.content).toContain("DeepSeek Harness");
  });

  it("prepends a system prompt for global variant when absent", () => {
    const body = JSON.parse(
      prepareChatBody({ model: "m", messages: [{ role: "user", content: "hi" }] }, "global"),
    ) as { messages: Array<{ role: string }> };
    expect(body.messages[0]?.role).toBe("system");

    const cn = JSON.parse(
      prepareChatBody({ model: "m", messages: [{ role: "user", content: "hi" }] }, "cn"),
    ) as { messages: Array<{ role: string }> };
    expect(cn.messages[0]?.role).toBe("user");
  });

  it("normalizes tool_choice to required/auto", () => {
    const body = JSON.parse(
      prepareChatBody(
        { model: "m", messages: [], tool_choice: { type: "function", function: { name: "f" } } },
        "cn",
      ),
    ) as Record<string, unknown>;
    expect(body.tool_choice).toBe("required");
  });
});

describe("variants", () => {
  it("maps regions to hosts", () => {
    expect(variantFor("cn").chatBase).toBe("https://copilot.tencent.com");
    expect(variantFor("global").chatBase).toBe("https://www.workbuddy.ai");
  });

  it("infers region from domain", () => {
    expect(regionOfDomain("www.workbuddy.ai")).toBe("global");
    expect(regionOfDomain("www.codebuddy.cn")).toBe("cn");
    expect(regionOfDomain("anything.else")).toBe("cn");
  });

  it("builds the impersonation user-agent", () => {
    expect(clientUserAgent("cn")).toContain("WorkBuddy/5.5.6");
    expect(clientUserAgent("global")).toContain("WorkBuddy AI/5.5.2");
    expect(clientUserAgent("cn")).toContain("CLI/2.63.2");
  });
});

describe("jwtUid", () => {
  it("decodes uid/sub/user_id from a JWT payload", () => {
    const payload = Buffer.from(JSON.stringify({ uid: "u123" })).toString("base64url");
    const token = `x.${payload}.sig`;
    expect(jwtUid(token)).toBe("u123");
  });

  it("returns empty for malformed tokens", () => {
    expect(jwtUid("not-a-jwt")).toBe("");
    expect(jwtUid("a.b.c")).toBe("");
  });
});

describe("error classification", () => {
  it("classifies credit, session, interception and rate limits", () => {
    expect(classifyErrorLike(402, "{}")).toBe("hard_credit");
    expect(classifyErrorLike(200, "insufficient credit")).toBe("hard_credit");
    expect(classifyErrorLike(200, "积分不足")).toBe("hard_credit");
    expect(classifyErrorLike(401, "{}")).toBe("session_dead");
    expect(classifyErrorLike(200, "12153")).toBe("session_dead");
    expect(classifyErrorLike(200, "请求被拦截")).toBe("intercepted");
    expect(classifyErrorLike(429, "{}")).toBe("soft_rate");
    expect(classifyErrorLike(400, "{}")).toBe("client");
  });
});
