/** API key management: create, reveal once, revoke. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { confirmDialog, copyText, emptyState, field, formatDate, openDialog, relativeTime, toast } from "../ui.js";

export async function renderKeys(root, { onChange } = {}) {
  let upstreams = [];
  try {
    upstreams = (await api.listUpstreams()).upstreams ?? [];
  } catch {
    upstreams = [];
  }

  const listSlot = h("div", { class: "md-stack" });
  await refresh();

  root.append(
    h(
      "div",
      { class: "callout" },
      icon("shield", 18),
      h(
        "div",
        {},
        "Keys are shown once at creation and stored only as a SHA-256 hash. Revoking is instant — the key stops working on the next request.",
      ),
    ),
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h("h2", { class: "md-card__title" }, "Your API keys"),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--filled", onclick: createKey },
          icon("plus", 18),
          "New key",
        ),
      ),
      listSlot,
    ),
  );

  async function refresh() {
    const { keys } = await api.listKeys();
    listSlot.replaceChildren(keys.length ? buildTable(keys) : emptyState({
      title: "No API keys yet",
      message: "Create a key to authenticate requests against /v1.",
    }));
  }

  function buildTable(keys) {
    const body = h("tbody");
    for (const key of keys) {
      const upstream = upstreams.find((entry) => entry.id === key.upstreamId);
      body.append(
        h(
          "tr",
          {},
          h(
            "td",
            {},
            h("div", { style: { fontWeight: "500" } }, key.name),
            h("div", { class: "muted mono", style: { fontSize: "12px" } }, key.hint),
          ),
          h(
            "td",
            {},
            key.revoked
              ? h("span", { class: "md-chip md-chip--error" }, icon("block", 14), "Revoked")
              : h("span", { class: "md-chip md-chip--success" }, icon("check", 14), "Active"),
          ),
          h("td", {}, upstream ? h("span", { class: "md-chip" }, upstream.alias) : h("span", { class: "muted" }, "Default")),
          h("td", { class: "num" }, key.dailyLimit ? String(key.dailyLimit) : "—"),
          h("td", {}, h("span", { class: "muted", style: { fontSize: "13px" } }, relativeTime(key.lastUsedAt))),
          h("td", {}, h("span", { class: "muted", style: { fontSize: "13px" } }, formatDate(key.createdAt))),
          h(
            "td",
            { class: "num" },
            h(
              "div",
              { class: "md-row", style: { justifyContent: "flex-end", gap: "4px" } },
              key.revoked
                ? h(
                    "button",
                    {
                      type: "button",
                      class: "md-btn md-btn--text md-btn--error",
                      onclick: async () => {
                        const ok = await confirmDialog({
                          title: "Delete key?",
                          message: `“${key.name}” will be removed permanently. Its usage history stays.`,
                          confirmLabel: "Delete",
                          danger: true,
                        });
                        if (!ok) return;
                        try {
                          await api.deleteKey(key.id);
                          toast("Key deleted");
                          await refresh();
                          onChange?.();
                        } catch (error) {
                          toast(error.message, "error");
                        }
                      },
                    },
                    icon("trash", 16),
                    "Delete",
                  )
                : h(
                    "button",
                    {
                      type: "button",
                      class: "md-btn md-btn--text md-btn--error",
                      onclick: async () => {
                        const ok = await confirmDialog({
                          title: "Revoke key?",
                          message: `Requests using “${key.name}” will fail immediately. This cannot be undone.`,
                          confirmLabel: "Revoke",
                          danger: true,
                        });
                        if (!ok) return;
                        try {
                          await api.revokeKey(key.id);
                          toast("Key revoked");
                          await refresh();
                          onChange?.();
                        } catch (error) {
                          toast(error.message, "error");
                        }
                      },
                    },
                    icon("block", 16),
                    "Revoke",
                  ),
            ),
          ),
        ),
      );
    }
    return h(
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
            h("th", {}, "Name"),
            h("th", {}, "Status"),
            h("th", {}, "Upstream"),
            h("th", {}, "Daily cap"),
            h("th", {}, "Last used"),
            h("th", {}, "Created"),
            h("th", {}, ""),
          ),
        ),
        body,
      ),
    );
  }

  async function createKey() {
    const name = field({ label: "Key name", name: "name", placeholder: "Laptop CLI", required: true });
    const limit = field({
      label: "Daily request limit (optional)",
      name: "dailyLimit",
      type: "number",
      placeholder: "Leave empty for unlimited",
    });

    const upstreamSelect = h(
      "select",
      { class: "md-select", name: "upstreamId" },
      h("option", { value: "" }, "Default upstream"),
      ...upstreams.map((upstream) => h("option", { value: upstream.id }, `${upstream.name} (${upstream.alias})`)),
    );

    const created = await openDialog({
      title: "Create API key",
      confirmLabel: "Create key",
      body: [
        name.node,
        limit.node,
        h("div", { class: "md-field" }, h("label", { class: "md-field__label" }, "Pin to upstream"), upstreamSelect),
      ],
      onSubmit: async () => {
        const payload = { name: name.input.value.trim() };
        const dailyLimit = limit.input.value.trim();
        if (dailyLimit !== "") payload.dailyLimit = Number(dailyLimit);
        if (upstreamSelect.value) payload.upstreamId = upstreamSelect.value;
        return api.createKey(payload);
      },
    });
    if (!created) return;
    await refresh();
    onChange?.();
    await showSecret(created.key, created.apiKey);
  }

  async function showSecret(rawKey, meta) {
    await openDialog({
      title: "Copy your key now",
      confirmLabel: "Done",
      cancelLabel: "Close",
      body: [
        h(
          "p",
          { class: "md-dialog__body" },
          `This is the only time “${meta.name}” can be displayed. Store it in your secret manager.`,
        ),
        h(
          "div",
          { class: "secret-line" },
          h("code", {}, rawKey),
          h(
            "button",
            { type: "button", class: "md-icon-btn", "aria-label": "Copy key", onclick: () => copyText(rawKey, "API key copied") },
            icon("copy", 18),
          ),
        ),
        h("div", { class: "callout callout--warn" }, icon("warning", 18), h("div", {}, "Lose this value and you must revoke the key and create another.")),
      ],
      onSubmit: () => true,
    });
  }
}
