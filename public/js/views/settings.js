/** Account settings: password rotation and a client setup reference. */

import { h, icon } from "../dom.js";
import { api } from "../api.js";
import { state } from "../state.js";
import { codeBlock, field, toast } from "../ui.js";

export async function renderSettings(root) {
  const account = await api.account();
  const endpoint = account.endpoint;

  const current = field({ label: "Current password", name: "currentPassword", type: "password", required: true });
  const next = field({
    label: "New password",
    name: "newPassword",
    type: "password",
    required: true,
    hint: "At least 8 characters. Other sessions are signed out.",
  });
  const errorSlot = h("p", { class: "md-field__error", hidden: true });
  const submit = h("button", { type: "submit", class: "md-btn md-btn--filled" }, "Update password");

  const form = h(
    "form",
    { class: "md-stack" },
    current.node,
    next.node,
    errorSlot,
    h("div", { class: "md-row" }, submit),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorSlot.hidden = true;
    submit.disabled = true;
    try {
      await api.changePassword(current.input.value, next.input.value);
      toast("Password updated");
      form.reset();
    } catch (error) {
      errorSlot.textContent = error.message;
      errorSlot.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });

  root.append(
    h(
      "div",
      { class: "md-card" },
      h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Account")),
      h(
        "div",
        { class: "md-stack", style: { gap: "4px" } },
        h("div", { class: "md-row", style: { gap: "8px" } }, h("strong", {}, state.user?.email ?? "—"), h("span", { class: "md-chip md-chip--primary" }, state.user?.role ?? "user")),
        h("span", { class: "muted", style: { fontSize: "13px" } }, `Gateway endpoint ${endpoint}`),
      ),
    ),
    h(
      "div",
      { class: "md-card" },
      h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Change password")),
      form,
    ),
    h(
      "div",
      { class: "md-card" },
      h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Connect a client")),
      h("p", { class: "md-card__subtitle" }, "Use the base URL below with any OpenAI SDK — nothing else to install."),
      codeBlock(`import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${endpoint}",
  apiKey: process.env.OMNIGATE_KEY,
});

const reply = await client.chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Hello" }],
});`, { language: "ts" }),
      h(
        "p",
        { class: "muted", style: { fontSize: "13px" } },
        "Streaming, embeddings and any other OpenAI route are proxy-transparent.",
      ),
    ),
    h(
      "div",
      { class: "md-card" },
      h("div", { class: "md-card__header" }, h("h2", { class: "md-card__title" }, "Routing models to upstreams")),
      h(
        "p",
        { class: "md-card__subtitle" },
        "Each API key uses its pinned (or the default) upstream. To reach a different upstream, prefix the model with its alias.",
      ),
      codeBlock(`# default upstream
{"model": "gpt-4o-mini"}

# a specific upstream alias
{"model": "workbuddy/gpt-4o-mini"}`, { language: "json" }),
    ),
    h(
      "div",
      { class: "callout" },
      icon("shield", 18),
      h(
        "div",
        {},
        "Upstream credentials are encrypted with AES-GCM before being written to D1. The key is derived from the SECRET binding; rotate it only after re-saving every upstream.",
      ),
    ),
  );
}
