/** Upstream (OpenAI-compatible endpoint) configuration. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { confirmDialog, emptyState, field, openDialog, toast } from "../ui.js";

export async function renderUpstreams(root, { onChange } = {}) {
  const listSlot = h("div", { class: "md-stack" });
  await refresh();

  root.append(
    h(
      "div",
      { class: "callout" },
      icon("plug", 18),
      h(
        "div",
        {},
        "An upstream is any OpenAI-compatible base URL — OpenAI, DeepSeek, OpenRouter, or a self-hosted reverse proxy. Credentials are encrypted at rest and never returned to the browser.",
      ),
    ),
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h("h2", { class: "md-card__title" }, "Upstream endpoints"),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--filled", onclick: () => editUpstream(null) },
          icon("plus", 18),
          "Add upstream",
        ),
      ),
      listSlot,
    ),
  );

  async function refresh() {
    const { upstreams } = await api.listUpstreams();
    listSlot.replaceChildren(
      upstreams.length
        ? h("div", { class: "md-stack" }, ...upstreams.map(card))
        : emptyState({
            title: "No upstream configured",
            message: "Add the OpenAI-compatible endpoint your gateway should call.",
            action: h(
              "button",
              { type: "button", class: "md-btn md-btn--tonal", onclick: () => editUpstream(null) },
              icon("plus", 18),
              "Add upstream",
            ),
          }),
    );
  }

  function card(upstream) {
    return h(
      "div",
      { class: "md-card md-card--filled" },
      h(
        "div",
        { class: "md-card__header" },
        h(
          "div",
          { style: { flex: "1", display: "grid", gap: "4px" } },
          h(
            "div",
            { class: "md-row", style: { gap: "8px" } },
            h("strong", {}, upstream.name),
            h("span", { class: "md-chip md-chip--primary mono" }, upstream.alias),
            upstream.kind === "workbuddy" ? h("span", { class: "md-chip" }, icon("plug", 14), "WorkBuddy") : null,
            upstream.isDefault ? h("span", { class: "md-chip md-chip--success" }, "Default") : null,
            upstream.enabled ? null : h("span", { class: "md-chip md-chip--warning" }, "Disabled"),
          ),
          h("span", { class: "muted mono", style: { fontSize: "12px", overflowWrap: "anywhere" } }, upstream.baseUrl),
        ),
      ),
      h(
        "div",
        { class: "md-row", style: { gap: "6px" } },
        upstream.models.length
          ? upstream.models.map((model) => h("span", { class: "md-chip mono" }, model))
          : h("span", { class: "muted", style: { fontSize: "12px" } }, "No models listed"),
        h("span", { class: "md-spacer" }),
        upstream.hasCredential
          ? h("span", { class: "md-chip" }, icon("key", 14), "Credential stored")
          : h("span", { class: "md-chip md-chip--warning" }, "No credential"),
      ),
      h(
        "div",
        { class: "md-row" },
        h(
          "button",
          { type: "button", class: "md-btn md-btn--text", onclick: () => test(upstream) },
          icon("bolt", 16),
          "Test",
        ),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--text", onclick: () => editUpstream(upstream) },
          "Edit",
        ),
        upstream.isDefault
          ? null
          : h(
              "button",
              {
                type: "button",
                class: "md-btn md-btn--text",
                onclick: async () => {
                  try {
                    await api.updateUpstream(upstream.id, { isDefault: true });
                    toast(`${upstream.alias} is now the default`);
                    await refresh();
                    onChange?.();
                  } catch (error) {
                    toast(error.message, "error");
                  }
                },
              },
              "Make default",
            ),
        h("span", { class: "md-spacer" }),
        h(
          "button",
          {
            type: "button",
            class: "md-btn md-btn--text md-btn--error",
            onclick: async () => {
              const ok = await confirmDialog({
                title: "Delete upstream?",
                message: `“${upstream.name}” will be removed. API keys pinned to it fall back to the default.`,
                confirmLabel: "Delete",
                danger: true,
              });
              if (!ok) return;
              try {
                await api.deleteUpstream(upstream.id);
                toast("Upstream deleted");
                await refresh();
                onChange?.();
              } catch (error) {
                toast(error.message, "error");
              }
            },
          },
          icon("trash", 16),
          "Delete",
        ),
      ),
    );
  }

  async function test(upstream) {
    toast(`Testing ${upstream.alias}…`);
    try {
      const result = await api.testUpstream(upstream.id);
      toast(
        result.ok ? `Reachable · HTTP ${result.status} · ${result.durationMs} ms` : `Failed: ${result.message}`,
        result.ok ? "neutral" : "error",
      );
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function editUpstream(upstream) {
    const name = field({ label: "Display name", name: "name", value: upstream?.name ?? "", required: true, placeholder: "WorkBuddy" });
    const alias = field({
      label: "Alias",
      name: "alias",
      value: upstream?.alias ?? "",
      required: true,
      placeholder: "workbuddy",
      hint: "Used as model prefix, e.g. workbuddy/your-model",
    });
    const baseUrl = field({
      label: "Base URL",
      name: "baseUrl",
      value: upstream?.baseUrl ?? "",
      required: true,
      placeholder: "https://api.openai.com",
      hint: "/v1 is appended automatically unless the URL already ends with it",
    });
    const apiKey = field({
      label: upstream ? "Replace credential (optional)" : "Upstream API key",
      name: "apiKey",
      type: "password",
      placeholder: upstream?.hasCredential ? "Stored — leave blank to keep" : "sk-…",
    });
    const models = h("textarea", {
      class: "md-textarea",
      name: "models",
      rows: 3,
      placeholder: "gpt-4o-mini, gpt-4o",
    });
    models.value = (upstream?.models ?? []).join(", ");

    const isDefault = h("input", { type: "checkbox", name: "isDefault", checked: upstream?.isDefault ?? false });
    const enabled = h("input", { type: "checkbox", name: "enabled", checked: upstream?.enabled ?? true });
    const streamUsage = h("input", { type: "checkbox", name: "streamUsage", checked: upstream?.streamUsage ?? true });

    const kind = h(
      "select",
      { class: "md-select", name: "kind" },
      h("option", { value: "openai", selected: (upstream?.kind ?? "openai") === "openai" }, "OpenAI-compatible"),
      h("option", { value: "workbuddy", selected: upstream?.kind === "workbuddy" }, "WorkBuddy (account pool)"),
    );

    const saved = await openDialog({
      title: upstream ? "Edit upstream" : "Add upstream",
      confirmLabel: upstream ? "Save changes" : "Add upstream",
      body: [
        name.node,
        alias.node,
        kindField(kind),
        baseUrl.node,
        apiKey.node,
        h(
          "div",
          { class: "md-field" },
          h("label", { class: "md-field__label" }, "Models"),
          models,
          h("span", { class: "md-field__hint" }, "Comma separated. Leave empty for WorkBuddy to use its live catalogue."),
        ),
        toggle("Use as default upstream", isDefault),
        toggle("Enabled", enabled),
        toggle("Request stream usage from upstream", streamUsage),
      ],
      onSubmit: async () => {
        const payload = {
          name: name.input.value.trim(),
          alias: alias.input.value.trim().toLowerCase(),
          baseUrl: baseUrl.input.value.trim(),
          models: models.value,
          isDefault: isDefault.checked,
          enabled: enabled.checked,
          streamUsage: streamUsage.checked,
          kind: kind.value,
        };
        const key = apiKey.input.value.trim();
        if (key !== "") payload.apiKey = key;
        return upstream ? api.updateUpstream(upstream.id, payload) : api.createUpstream(payload);
      },
    });

    if (!saved) return;
    toast(upstream ? "Upstream updated" : "Upstream added");
    await refresh();
    onChange?.();
  }
}

function toggle(label, input) {
  return h(
    "label",
    { class: "md-switch" },
    input,
    h("span", { class: "md-switch__track", "aria-hidden": "true" }),
    h("span", {}, label),
  );
}

function kindField(kind) {
  return h(
    "div",
    { class: "md-field" },
    h("label", { class: "md-field__label" }, "Type"),
    kind,
    h(
      "span",
      { class: "md-field__hint" },
      "WorkBuddy routes through the account pool you configure on the WorkBuddy page, instead of a static base URL.",
    ),
  );
}
