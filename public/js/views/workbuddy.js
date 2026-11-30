/** WorkBuddy account pool management. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { confirmDialog, emptyState, field, openDialog, relativeTime, toast } from "../ui.js";

export async function renderWorkBuddy(root, { onChange } = {}) {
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
        "WorkBuddy has no public OpenAI API. OmniGate talks to its private endpoint on your behalf using a WorkBuddy account — sign in via the official flow, or paste an access token. Credentials are encrypted at rest and never returned to the browser.",
      ),
    ),
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h(
          "div",
          { style: { flex: "1" } },
          h("h2", { class: "md-card__title" }, "WorkBuddy accounts"),
          h("p", { class: "md-card__subtitle" }, "Each region (CN / Global) has its own account pool and model catalogue."),
        ),
        h(
          "div",
          { class: "md-row", style: { gap: "8px" } },
          h(
            "button",
            { type: "button", class: "md-btn md-btn--tonal", onclick: () => login("cn") },
            icon("plug", 18),
            "Link CN account",
          ),
          h(
            "button",
            { type: "button", class: "md-btn md-btn--tonal", onclick: () => login("global") },
            icon("plug", 18),
            "Link Global account",
          ),
          h(
            "button",
            { type: "button", class: "md-btn md-btn--filled", onclick: () => importToken() },
            icon("key", 18),
            "Import token",
          ),
        ),
      ),
      listSlot,
    ),
  );

  async function refresh() {
    const { accounts } = await api.listWorkBuddyAccounts();
    listSlot.replaceChildren(
      accounts.length
        ? h("div", { class: "md-stack" }, ...accounts.map(card))
        : emptyState({
            title: "No WorkBuddy accounts yet",
            message: "Link an account or paste an access token to start routing requests.",
          }),
    );
  }

  function card(account) {
    const regionLabel = account.region === "global" ? "WorkBuddy AI · Global" : "WorkBuddy · CN";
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
            h("strong", {}, account.label),
            h("span", { class: "md-chip md-chip--primary" }, regionLabel),
            account.enabled ? null : h("span", { class: "md-chip md-chip--warning" }, "Disabled"),
          ),
          h("span", { class: "muted mono", style: { fontSize: "12px" } }, `uid ${account.uid || "—"}${account.enterpriseId ? ` · ent ${account.enterpriseId}` : ""}`),
          h("span", { class: "muted", style: { fontSize: "12px" } }, `Last used ${relativeTime(account.lastUsedAt)}`),
          account.lastError ? h("span", { class: "md-chip md-chip--error", style: { maxWidth: "100%" } }, account.lastError) : null,
        ),
      ),
      h(
        "div",
        { class: "md-row" },
        h(
          "button",
          { type: "button", class: "md-btn md-btn--text", onclick: () => checkin(account) },
          icon("check", 16),
          "Check in",
        ),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--text", onclick: () => catalog(account) },
          icon("refresh", 16),
          "Refresh models",
        ),
        h(
          "button",
          {
            type: "button",
            class: "md-btn md-btn--text",
            onclick: async () => {
              await api.setWorkBuddyAccountEnabled(account.id, !account.enabled);
              toast(account.enabled ? "Account disabled" : "Account enabled");
              await refresh();
              onChange?.();
            },
          },
          account.enabled ? "Disable" : "Enable",
        ),
        h("span", { class: "md-spacer" }),
        h(
          "button",
          {
            type: "button",
            class: "md-btn md-btn--text md-btn--error",
            onclick: async () => {
              const ok = await confirmDialog({
                title: "Remove account?",
                message: `“${account.label}” will be removed and its tokens deleted.`,
                confirmLabel: "Remove",
                danger: true,
              });
              if (!ok) return;
              await api.deleteWorkBuddyAccount(account.id);
              toast("Account removed");
              await refresh();
              onChange?.();
            },
          },
          icon("trash", 16),
          "Remove",
        ),
      ),
    );
  }

  async function login(region) {
    const result = await api.workbuddyLoginStart(region);
    // Open the auth URL in a new tab and poll until the user completes it.
    window.open(result.authUrl, "_blank", "noopener");
    toast("Complete authorization in the opened tab…");

    await openDialog({
      title: `Link ${region === "global" ? "WorkBuddy AI" : "WorkBuddy"} account`,
      confirmLabel: "Done",
      cancelLabel: "Cancel",
      body: [
        h("p", { class: "md-dialog__body" }, "Finish signing in in the browser tab, then come back. OmniGate polls every 2 seconds."),
        h(
          "div",
          { class: "secret-line" },
          h("code", {}, result.authUrl),
          h("button", { type: "button", class: "md-icon-btn", "aria-label": "Open", onclick: () => window.open(result.authUrl, "_blank", "noopener") }, icon("arrow", 18)),
        ),
      ],
      onSubmit: () => pollUntilDone(result.state),
    });

    await refresh();
    onChange?.();
  }

  async function pollUntilDone(state) {
    // Poll for up to ~2 minutes.
    for (let index = 0; index < 60; index += 1) {
      const result = await api.workbuddyLoginPoll(state);
      if (result.status === "ok") {
        toast("Account linked");
        return true;
      }
      if (result.status === "error") {
        throw new Error(result.message ?? "Login failed");
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error("Authorization timed out");
  }

  async function importToken() {
    const region = h(
      "select",
      { class: "md-select", name: "region" },
      h("option", { value: "cn" }, "WorkBuddy · CN"),
      h("option", { value: "global" }, "WorkBuddy AI · Global"),
    );
    const accessToken = field({ label: "Access token", name: "accessToken", type: "password", required: true, placeholder: "eyJ…" });
    const refreshToken = field({ label: "Refresh token (optional)", name: "refreshToken", type: "password" });
    const label = field({ label: "Label (optional)", name: "label", placeholder: "auto-filled from uid" });

    const created = await openDialog({
      title: "Import WorkBuddy account",
      confirmLabel: "Import",
      body: [
        h("div", { class: "md-field" }, h("label", { class: "md-field__label" }, "Region"), region),
        accessToken.node,
        refreshToken.node,
        label.node,
      ],
      onSubmit: () =>
        api.importWorkBuddyAccount({
          region: region.value,
          accessToken: accessToken.input.value.trim(),
          refreshToken: refreshToken.input.value.trim(),
          label: label.input.value.trim(),
        }),
    });

    if (!created) return;
    toast("Account imported");
    await refresh();
    onChange?.();
  }

  async function catalog(account) {
    toast(`Fetching ${account.region} catalogue…`);
    try {
      const result = await api.workbuddyCatalog(account.region);
      toast(`Catalogue: ${result.models.length} model(s)`);
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function checkin(account) {
    toast(`Checking in ${account.label}…`);
    try {
      const result = await api.workbuddyCheckin(account.id);
      toast(result.message, result.ok ? "neutral" : "error");
    } catch (error) {
      toast(error.message, "error");
    }
  }
}
