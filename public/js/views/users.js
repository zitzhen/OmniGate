/** Admin-only user management. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { confirmDialog, emptyState, field, formatDate, openDialog, toast } from "../ui.js";
import { state } from "../state.js";

export async function renderUsers(root) {
  const listSlot = h("div", { class: "md-stack" });
  await refresh();

  root.append(
    h(
      "div",
      { class: "md-card" },
      h(
        "div",
        { class: "md-card__header" },
        h(
          "div",
          { style: { flex: "1" } },
          h("h2", { class: "md-card__title" }, "Accounts"),
          h("p", { class: "md-card__subtitle" }, "Disabling an account revokes its sessions and blocks its API keys immediately."),
        ),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--tonal", onclick: createUser },
          icon("plus", 18),
          "Create account",
        ),
      ),
      listSlot,
    ),
  );

  async function refresh() {
    const { users } = await api.listUsers();
    listSlot.replaceChildren(
      users.length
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
                  h("th", {}, "Email"),
                  h("th", {}, "Role"),
                  h("th", {}, "Status"),
                  h("th", {}, "Keys"),
                  h("th", {}, "Joined"),
                  h("th", {}, ""),
                ),
              ),
              h("tbody", {}, ...users.map(row)),
            ),
          )
        : emptyState({ title: "No accounts", message: "No users exist yet." }),
    );
  }

  function row(user) {
    const isSelf = user.id === state.user?.id;
    return h(
      "tr",
      {},
      h("td", {}, h("div", { style: { fontWeight: "500" } }, user.email), isSelf ? h("div", { class: "muted", style: { fontSize: "12px" } }, "you") : null),
      h(
        "td",
        {},
        h("span", { class: `md-chip ${user.role === "admin" ? "md-chip--primary" : ""}` }, user.role),
      ),
      h(
        "td",
        {},
        user.status === "active"
          ? h("span", { class: "md-chip md-chip--success" }, "active")
          : h("span", { class: "md-chip md-chip--error" }, "disabled"),
      ),
      h("td", { class: "num" }, String(user.active_keys)),
      h("td", { class: "muted", style: { fontSize: "13px" } }, formatDate(user.created_at)),
      h(
        "td",
        { class: "num" },
        h(
          "div",
          { class: "md-row", style: { justifyContent: "flex-end", gap: "4px" } },
          h(
            "button",
            {
              type: "button",
              class: "md-btn md-btn--text",
              disabled: isSelf,
              onclick: () => changeRole(user),
            },
            user.role === "admin" ? "Make user" : "Make admin",
          ),
          h(
            "button",
            {
              type: "button",
              class: "md-btn md-btn--text",
              onclick: () => resetPassword(user),
            },
            "Reset password",
          ),
          h(
            "button",
            {
              type: "button",
              class: `md-btn md-btn--text ${user.status === "active" ? "md-btn--error" : ""}`,
              disabled: isSelf && user.status === "active",
              onclick: () => toggleStatus(user),
            },
            user.status === "active" ? "Disable" : "Enable",
          ),
        ),
      ),
    );
  }

  async function changeRole(user) {
    const next = user.role === "admin" ? "user" : "admin";
    try {
      await api.updateUser(user.id, { role: next });
      toast(`Role set to ${next}`);
      await refresh();
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function toggleStatus(user) {
    const disabling = user.status === "active";
    if (disabling) {
      const ok = await confirmDialog({
        title: "Disable account?",
        message: `${user.email} loses access immediately; every session and API key stops working.`,
        confirmLabel: "Disable",
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await api.updateUser(user.id, { status: disabling ? "disabled" : "active" });
      toast(disabling ? "Account disabled" : "Account enabled");
      await refresh();
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function resetPassword(user) {
    const password = field({ label: "New password", name: "password", type: "password", required: true });
    const done = await openDialog({
      title: `Reset password for ${user.email}`,
      confirmLabel: "Set password",
      body: [password.node, h("div", { class: "callout callout--warn" }, icon("warning", 18), h("div", {}, "All active sessions for this account are signed out."))],
      onSubmit: () => api.updateUser(user.id, { password: password.input.value }),
    });
    if (done) {
      toast("Password updated");
      await refresh();
    }
  }

  async function createUser() {
    const email = field({ label: "Email", name: "email", type: "email", required: true });
    const password = field({ label: "Temporary password", name: "password", type: "password", required: true });
    const role = h(
      "select",
      { class: "md-select" },
      h("option", { value: "user" }, "user"),
      h("option", { value: "admin" }, "admin"),
    );
    const created = await openDialog({
      title: "Create account",
      confirmLabel: "Create",
      body: [
        email.node,
        password.node,
        h("div", { class: "md-field" }, h("label", { class: "md-field__label" }, "Role"), role),
        h("p", { class: "md-dialog__body" }, "The account is created with this password; ask the user to change it after the first sign-in."),
      ],
      onSubmit: () => api.createUser({ email: email.input.value, password: password.input.value, role: role.value }),
    });
    if (created) {
      toast("Account created");
      await refresh();
    }
  }
}
