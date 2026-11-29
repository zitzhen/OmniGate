/** Dashboard: endpoint, quick-start snippet and 30-day counters. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { state } from "../state.js";
import { codeBlock, copyText, emptyState, formatNumber } from "../ui.js";

export async function renderOverview(root, { navigate }) {
  const [account, daily, recent] = await Promise.all([
    api.account(),
    api.dailyUsage(14),
    api.recentUsage(8),
  ]);

  const endpoint = account.endpoint;
  const { usage } = account;

  const card = (label, value, hint) =>
    h(
      "div",
      { class: "md-card md-card--filled" },
      h("div", { class: "stat" }, h("span", { class: "stat__label" }, label), h("span", { class: "stat__value" }, value), hint ? h("span", { class: "stat__hint" }, hint) : null),
    );

  const spark = buildSpark(daily.days);

  root.append(
    h(
      "div",
      { class: "md-card md-card--elevated" },
      h(
        "div",
        { class: "md-card__header" },
        h("div", { style: { flex: "1" } }, h("h2", { class: "md-card__title" }, "Your endpoint"), h("p", { class: "md-card__subtitle" }, "Point any OpenAI client at this base URL. No plugin, no proxy of your own.")),
        h("span", { class: "md-chip md-chip--primary" }, icon("shield", 14), "OpenAI compatible"),
      ),
      h(
        "div",
        { class: "secret-line" },
        h("code", {}, endpoint),
        h(
          "button",
          { type: "button", class: "md-icon-btn", "aria-label": "Copy endpoint", onclick: () => copyText(endpoint, "Endpoint copied") },
          icon("copy", 18),
        ),
      ),
      h(
        "p",
        { class: "md-card__subtitle" },
        "Authenticate with ",
        h("code", { class: "md-code" }, "Authorization: Bearer sk-og-…"),
        ". Create a key under API keys.",
      ),
    ),
    h(
      "div",
      { class: "md-grid" },
      card("Requests · 30d", formatNumber(usage.requests), `${formatNumber(usage.errors)} errors`),
      card("Prompt tokens · 30d", formatNumber(usage.promptTokens)),
      card("Completion tokens · 30d", formatNumber(usage.completionTokens)),
      card("Active keys", formatNumber(account.activeKeys), `${account.upstreamCount} upstream(s)`),
    ),
    h(
      "div",
      { class: "md-card" },
      h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Traffic · last 14 days")),
      daily.days.length ? spark : emptyState({ title: "No traffic yet", message: "Requests appear here as soon as a client calls the gateway." }),
    ),
    h(
      "div",
      { class: "md-grid", style: { alignItems: "start" } },
      h(
        "div",
        { class: "md-card" },
        h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Quick start")),
        h("p", { class: "md-card__subtitle" }, "Any OpenAI SDK works unchanged — only the base URL and key differ."),
        codeBlock(`curl ${endpoint}/chat/completions \\
  -H "Authorization: Bearer $OMNIGATE_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'`, {
          language: "bash",
        }),
        h(
          "div",
          { class: "md-row" },
          h(
            "button",
            { type: "button", class: "md-btn md-btn--tonal", onclick: () => navigate("keys") },
            icon("key", 18),
            "Manage keys",
          ),
          h(
            "button",
            { type: "button", class: "md-btn md-btn--outlined", onclick: () => navigate("upstreams") },
            icon("plug", 18),
            "Configure upstreams",
          ),
        ),
      ),
      h(
        "div",
        { class: "md-card" },
        h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Recent requests")),
        recent.entries.length
          ? h(
              "div",
              { class: "md-stack", style: { gap: "8px" } },
              ...recent.entries.map((entry) =>
                h(
                  "div",
                  { class: "md-row", style: { gap: "8px", justifyContent: "space-between" } },
                  h(
                    "span",
                    { class: "mono truncate", style: { flex: "1", fontSize: "13px" } },
                    entry.model,
                  ),
                  h(
                    "span",
                    { class: `md-chip ${entry.status >= 400 ? "md-chip--error" : "md-chip--success"}` },
                    String(entry.status),
                  ),
                  h("span", { class: "muted", style: { fontSize: "12px", whiteSpace: "nowrap" } }, `${entry.duration_ms} ms`),
                ),
              ),
            )
          : emptyState({ title: "Nothing yet", message: "Your recent gateway calls will be listed here." }),
        h(
          "div",
          { class: "md-row" },
          h("button", { type: "button", class: "md-btn md-btn--text", onclick: () => navigate("usage") }, "All activity", icon("arrow", 16)),
        ),
      ),
    ),
    h(
      "div",
      { class: "callout" },
      icon("info", 18),
      h(
        "div",
        {},
        "OmniGate never stores client-visible keys in plaintext. Signing out of this console does not affect issued API keys.",
      ),
    ),
    h(
      "p",
      { class: "muted", style: { fontSize: "12px" } },
      `Signed in as ${state.user?.email ?? "—"} · role ${state.user?.role ?? "user"}`,
    ),
  );

}

function buildSpark(days) {
  const byDay = new Map(days.map((day) => [day.day, day.requests]));
  const series = [];
  for (let index = 13; index >= 0; index -= 1) {
    const date = new Date(Date.now() - index * 86_400_000).toISOString().slice(0, 10);
    series.push({ day: date, requests: byDay.get(date) ?? 0 });
  }
  const max = Math.max(1, ...series.map((point) => point.requests));
  return h(
    "div",
    { class: "md-stack", style: { gap: "8px" } },
    h(
      "div",
      { class: "spark" },
      ...series.map((point) =>
        h("div", {
          class: "spark__bar",
          style: { height: `${Math.max(6, (point.requests / max) * 100)}%` },
          title: `${point.day}: ${point.requests} request(s)`,
        }),
      ),
    ),
    h(
      "div",
      { class: "md-row", style: { justifyContent: "space-between" } },
      h("span", { class: "muted", style: { fontSize: "12px" } }, series[0]?.day ?? ""),
      h("span", { class: "muted", style: { fontSize: "12px" } }, series.at(-1)?.day ?? ""),
    ),
  );
}
