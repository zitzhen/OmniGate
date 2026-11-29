/** Sign-in / sign-up screen. */

import { h, replace } from "../dom.js";
import { api } from "../api.js";
import { state, refreshUser } from "../state.js";
import { field, toast } from "../ui.js";

export function renderAuth(root, { onSignedIn }) {
  const isSetup = state.config.setupRequired;
  const modes = state.config.signupOpen || isSetup ? ["login", "register"] : ["login"];
  let mode = isSetup ? "register" : "login";

  const formSlot = h("div", { class: "md-stack" });
  const errorSlot = h("p", { class: "md-field__error", hidden: true });
  const submit = h("button", { type: "submit", class: "md-btn md-btn--filled md-btn--block" }, "Continue");
  const tabs = h("div", { class: "md-row" });

  const email = field({
    label: "Email",
    name: "email",
    type: "email",
    required: true,
    autocomplete: "email",
    placeholder: "you@example.com",
  });
  const password = field({
    label: "Password",
    name: "password",
    type: "password",
    required: true,
    autocomplete: "current-password",
    hint: `At least ${state.config.minPasswordLength} characters`,
  });

  const form = h(
    "form",
    { class: "md-stack", novalidate: true },
    email.node,
    password.node,
    errorSlot,
    submit,
  );

  function paintTabs() {
    replace(
      tabs,
      ...modes.map((value) =>
        h(
          "button",
          {
            type: "button",
            class: "md-btn md-btn--text",
            style: { opacity: value === mode ? "1" : "0.55" },
            onclick: () => {
              mode = value;
              paintTabs();
            },
          },
          value === "login" ? "Sign in" : "Create account",
        ),
      ),
    );
    password.input.autocomplete = mode === "login" ? "current-password" : "new-password";
    submit.textContent = mode === "login" ? "Sign in" : "Create account";
  }
  paintTabs();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorSlot.hidden = true;
    submit.disabled = true;
    submit.textContent = mode === "login" ? "Signing in…" : "Creating…";
    try {
      if (mode === "login") await api.login(email.input.value, password.input.value);
      else await api.register(email.input.value, password.input.value);
      await refreshUser();
      toast(mode === "login" ? "Signed in" : "Account created");
      onSignedIn?.();
    } catch (error) {
      errorSlot.textContent = error.message;
      errorSlot.hidden = false;
    } finally {
      submit.disabled = false;
      paintTabs();
    }
  });

  replace(
    root,
    h(
      "div",
      { class: "auth-shell" },
      h(
        "div",
        { class: "auth-card" },
        h(
          "div",
          { class: "auth-brand" },
          h("div", { class: "md-nav__mark" }, "OG"),
          h(
            "div",
            {},
            h("div", { class: "md-nav__title" }, state.config.appName),
            h("div", { class: "md-nav__subtitle" }, "OpenAI-compatible gateway"),
          ),
        ),
        h("h1", { class: "auth-headline" }, isSetup ? "Set up your gateway" : "Welcome back"),
        h(
          "p",
          { class: "auth-sub" },
          isSetup
            ? "The first account becomes the administrator of this deployment."
            : "Sign in to manage endpoints, API keys and usage.",
        ),
        modes.length > 1 ? tabs : null,
        form,
        h(
          "p",
          { class: "auth-alt" },
          state.config.signupOpen || isSetup
            ? null
            : "Registration is closed. Ask an administrator for an account.",
        ),
      ),
    ),
  );
  requestAnimationFrame(() => email.input.focus());
}
