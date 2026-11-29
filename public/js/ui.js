/** Snackbar, dialog and clipboard helpers shared by every view. */

import { h, replace, icon } from "./dom.js";

let snackbarEl = null;
let snackbarTimer = null;

export function toast(message, tone = "neutral") {
  snackbarEl ??= document.getElementById("snackbar");
  if (!snackbarEl) return;
  snackbarEl.textContent = message;
  snackbarEl.dataset.tone = tone;
  snackbarEl.dataset.visible = "true";
  window.clearTimeout(snackbarTimer);
  snackbarTimer = window.setTimeout(() => {
    snackbarEl.dataset.visible = "false";
  }, tone === "error" ? 5200 : 3200);
}

export async function copyText(value, successMessage = "Copied to clipboard") {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    toast(successMessage);
    return true;
  } catch {
    toast("Copy failed — select the text manually", "error");
    return false;
  }
}

/**
 * Opens a modal dialog and resolves with whatever `onSubmit` returns, or
 * `null` when the user dismisses it.
 */
export function openDialog({ title, body, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false, onSubmit }) {
  return new Promise((resolve) => {
    const scrim = h("div", { class: "md-scrim", role: "presentation" });
    const form = h("form", { class: "md-dialog", role: "dialog", "aria-modal": "true", "aria-label": title });
    const errorSlot = h("p", { class: "md-field__error", hidden: true });
    let busy = false;

    const cancel = () => {
      scrim.remove();
      document.removeEventListener("keydown", onKeydown);
      resolve(null);
    };

    const confirmButton = h(
      "button",
      { type: "submit", class: `md-btn ${danger ? "md-btn--danger" : "md-btn--filled"}` },
      confirmLabel,
    );

    form.append(
      h("h2", { class: "md-dialog__title" }, title),
      ...(Array.isArray(body) ? body : [body]),
      errorSlot,
      h(
        "div",
        { class: "md-dialog__actions" },
        h("button", { type: "button", class: "md-btn md-btn--text", onclick: cancel }, cancelLabel),
        confirmButton,
      ),
    );

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      busy = true;
      confirmButton.disabled = true;
      errorSlot.hidden = true;
      try {
        const result = await onSubmit?.(form);
        scrim.remove();
        document.removeEventListener("keydown", onKeydown);
        resolve(result ?? true);
      } catch (error) {
        errorSlot.textContent = error.message ?? "Something went wrong";
        errorSlot.hidden = false;
        busy = false;
        confirmButton.disabled = false;
      }
    });

    scrim.addEventListener("click", (event) => {
      if (event.target === scrim) cancel();
    });

    const onKeydown = (event) => {
      if (event.key === "Escape") cancel();
    };
    document.addEventListener("keydown", onKeydown);

    scrim.appendChild(form);
    document.body.appendChild(scrim);
    requestAnimationFrame(() => {
      const focusable = form.querySelector("input, textarea, select, button[type=submit]");
      focusable?.focus();
    });
  });
}

export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false }) {
  return openDialog({
    title,
    body: h("p", { class: "md-dialog__body" }, message),
    confirmLabel,
    danger,
    onSubmit: () => true,
  });
}

/** A labelled text field used inside dialogs and forms. */
export function field({ label, hint, type = "text", name, value = "", placeholder = "", required = false, autocomplete }) {
  const id = `f-${name}-${Math.random().toString(36).slice(2, 8)}`;
  const input = h("input", {
    id,
    class: "md-input",
    type,
    name,
    value,
    placeholder,
    required,
    autocomplete,
  });
  return {
    input,
    node: h(
      "div",
      { class: "md-field" },
      h("label", { class: "md-field__label", for: id }, label),
      input,
      hint ? h("span", { class: "md-field__hint" }, hint) : null,
    ),
  };
}

export function codeBlock(code, { language } = {}) {
  const copyButton = h(
    "button",
    {
      type: "button",
      class: "md-icon-btn code-block__copy",
      title: "Copy",
      "aria-label": "Copy code",
      onclick: () => copyText(code),
    },
    icon("copy", 18),
  );
  return h(
    "div",
    { class: "code-block-wrap", style: { position: "relative" } },
    h("pre", { class: "code-block", "data-language": language ?? "" }, h("code", {}, code)),
    copyButton,
  );
}

const numberFormat = new Intl.NumberFormat();
export function formatNumber(value) {
  return numberFormat.format(Number(value ?? 0));
}

export function formatDate(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function relativeTime(iso) {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "never";
  const delta = Date.now() - then;
  if (delta < 45_000) return "just now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} d ago`;
  return formatDate(iso);
}

export function emptyState({ title, message, action }) {
  return h(
    "div",
    { class: "md-empty" },
    h("div", { class: "md-empty__icon" }, icon("info", 28)),
    h("strong", {}, title),
    h("span", {}, message),
    action ?? null,
  );
}

export { replace };
