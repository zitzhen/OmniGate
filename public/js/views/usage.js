/** Usage view: daily chart plus the raw request log. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { emptyState, formatNumber, relativeTime } from "../ui.js";

export async function renderUsage(root) {
  const [daily, recent] = await Promise.all([api.dailyUsage(14), api.recentUsage(50)]);
  const total = daily.days.reduce((sum, day) => sum + day.requests, 0);

  root.append(
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h("h2", { class: "md-card__title" }, "Requests per day"),
        h("span", { class: "md-chip" }, `${formatNumber(total)} in 14 days`),
      ),
      daily.days.length
        ? h(
            "div",
            { class: "md-table-wrap" },
            h(
              "table",
              { class: "md-table" },
              h("thead", {}, h("tr", {}, h("th", {}, "Day"), h("th", {}, "Requests"), h("th", {}, "Prompt"), h("th", {}, "Completion"))),
              h(
                "tbody",
                {},
                ...[...daily.days].reverse().map((day) =>
                  h(
                    "tr",
                    {},
                    h("td", { class: "mono" }, day.day),
                    h("td", { class: "num" }, formatNumber(day.requests)),
                    h("td", { class: "num" }, formatNumber(day.prompt_tokens)),
                    h("td", { class: "num" }, formatNumber(day.completion_tokens)),
                  ),
                ),
              ),
            ),
          )
        : emptyState({ title: "No usage recorded", message: "Daily totals appear after the first request." }),
    ),
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h("h2", { class: "md-card__title" }, "Request log"),
        h("span", { class: "md-chip" }, "latest 50"),
      ),
      recent.entries.length
        ? h(
            "div",
            { class: "md-table-wrap" },
            h(
              "table",
              { class: "md-table" },
              h(
                "thead",
                {},
                h(
                  "tr",
                  {},
                  h("th", {}, "When"),
                  h("th", {}, "Model"),
                  h("th", {}, "Status"),
                  h("th", {}, "Tokens"),
                  h("th", {}, "Duration"),
                  h("th", {}, "Mode"),
                ),
              ),
              h(
                "tbody",
                {},
                ...recent.entries.map((entry) =>
                  h(
                    "tr",
                    {},
                    h("td", { class: "muted", style: { whiteSpace: "nowrap", fontSize: "13px" } }, relativeTime(entry.created_at)),
                    h("td", { class: "mono truncate" }, entry.model),
                    h(
                      "td",
                      {},
                      h(
                        "span",
                        { class: `md-chip ${entry.status >= 400 ? "md-chip--error" : "md-chip--success"}` },
                        String(entry.status),
                      ),
                    ),
                    h(
                      "td",
                      { class: "num" },
                      `${formatNumber(entry.prompt_tokens)} / ${formatNumber(entry.completion_tokens)}`,
                    ),
                    h("td", { class: "num" }, `${entry.duration_ms} ms`),
                    h(
                      "td",
                      {},
                      entry.stream
                        ? h("span", { class: "md-chip" }, icon("bolt", 14), "stream")
                        : h("span", { class: "md-chip" }, "json"),
                    ),
                  ),
                ),
              ),
            ),
          )
        : emptyState({ title: "No requests yet", message: "Calls made through /v1 show up here with token counts." }),
    ),
  );
}
