/** Console shell: navigation, routing and view mounting. */

import { h, icon, replace } from "./dom.js";
import { api } from "./api.js";
import { state, bootstrap } from "./state.js";
import { renderAuth } from "./views/auth.js";
import { renderOverview } from "./views/overview.js";
import { renderKeys } from "./views/keys.js";
import { renderUpstreams } from "./views/upstreams.js";
import { renderWorkBuddy } from "./views/workbuddy.js";
import { renderUsage } from "./views/usage.js";
import { renderUsers } from "./views/users.js";
import { renderSettings } from "./views/settings.js";
import { toast } from "./ui.js";

const ROUTES = [
  { id: "overview", label: "Overview", icon: "overview", render: renderOverview },
  { id: "keys", label: "API keys", icon: "key", render: renderKeys },
  { id: "upstreams", label: "Upstreams", icon: "upstream", render: renderUpstreams },
  { id: "workbuddy", label: "WorkBuddy", icon: "plug", render: renderWorkBuddy },
  { id: "usage", label: "Usage", icon: "chart", render: renderUsage },
  { id: "users", label: "Users", icon: "users", adminOnly: true, render: renderUsers },
  { id: "settings", label: "Settings", icon: "settings", render: renderSettings },
];

const root = document.getElementById("app");
let mounted = null;

function visibleRoutes() {
  return ROUTES.filter((route) => !route.adminOnly || state.user?.role === "admin");
}

function currentRouteId() {
  const id = window.location.hash.replace(/^#\/?/u, "").split("?")[0];
  const routes = visibleRoutes();
  return routes.some((route) => route.id === id) ? id : "overview";
}

export function navigate(id) {
  if (currentRouteId() === id) {
    void mount(id);
    return;
  }
  window.location.hash = `#/${id}`;
}

async function mount(id) {
  if (!mounted) return;
  const route = ROUTES.find((entry) => entry.id === id) ?? ROUTES[0];
  mounted.title.textContent = route.label;
  replace(mounted.content, h("div", { class: "boot-spinner", style: { margin: "48px auto" } }));
  mounted.fab.hidden = true;
  try {
    replace(mounted.content);
    await route.render(mounted.content, { navigate, onChange: () => undefined });
    mounted.fab.hidden = route.id !== "overview" && route.id !== "keys";
    mounted.navItems.forEach((item, itemId) => {
      if (itemId === route.id) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
  } catch (error) {
    if (error.status === 401) {
      state.user = null;
      start();
      return;
    }
    replace(
      mounted.content,
      h(
        "div",
        { class: "md-card md-card--filled" },
        h("h2", { class: "md-card__title" }, "Could not load this view"),
        h("p", { class: "md-card__subtitle" }, error.message ?? "Unknown error"),
        h(
          "button",
          { type: "button", class: "md-btn md-btn--tonal", onclick: () => mount(id) },
          icon("refresh", 18),
          "Retry",
        ),
      ),
    );
  }
}

function renderShell() {
  const routes = visibleRoutes();
  const navItems = new Map();
  const navList = h("nav", { class: "md-nav", "aria-label": "Sections" });

  navList.append(
    h(
      "div",
      { class: "md-nav__brand" },
      h("div", { class: "md-nav__mark" }, "OG"),
      h(
        "div",
        {},
        h("div", { class: "md-nav__title" }, state.config.appName),
        h("div", { class: "md-nav__subtitle" }, "OpenAI gateway"),
      ),
    ),
  );

  for (const route of routes) {
    const item = h(
      "button",
      { type: "button", class: "md-nav__item", onclick: () => navigate(route.id) },
      icon(route.icon, 20),
      h("span", { class: "md-nav__label" }, route.label),
    );
    navItems.set(route.id, item);
    navList.appendChild(item);
  }

  navList.appendChild(
    h(
      "div",
      { class: "md-nav__footer" },
      h("div", { class: "md-nav__email", title: state.user?.email ?? "" }, state.user?.email ?? ""),
      h(
        "button",
        {
          type: "button",
          class: "md-btn md-btn--text",
          style: { justifyContent: "flex-start", padding: "0" },
          onclick: signOut,
        },
        icon("logout", 18),
        "Sign out",
      ),
    ),
  );

  const title = h("h1", { class: "md-topbar__title" }, "");
  const content = h("main", { class: "md-content", id: "main-content" });
  const fab = h(
    "button",
    { type: "button", class: "md-fab", hidden: true, onclick: () => navigate("keys") },
    icon("plus", 22),
    "New API key",
  );

  const topbar = h(
    "header",
    { class: "md-topbar" },
    title,
    h(
      "div",
      { class: "md-topbar__actions" },
      h(
        "button",
        {
          type: "button",
          class: "md-btn md-btn--text",
          onclick: () => copyEndpoint(),
          title: "Copy the /v1 endpoint",
        },
        icon("copy", 18),
        "Endpoint",
      ),
    ),
  );

  replace(
    root,
    navList,
    h("div", { class: "md-main" }, topbar, content),
    fab,
  );

  window.addEventListener(
    "scroll",
    () => {
      topbar.dataset.scrolled = String(window.scrollY > 8);
    },
    { passive: true },
  );

  mounted = { navItems, title, content, fab };
}

async function copyEndpoint() {
  try {
    const { endpoint } = await api.account();
    const { copyText } = await import("./ui.js");
    await copyText(endpoint, "Endpoint copied");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function signOut() {
  try {
    await api.logout();
  } catch {
    // clearing the local state is enough
  }
  state.user = null;
  window.location.hash = "";
  start();
  toast("Signed out");
}

async function start() {
  replace(root, h("div", { class: "boot-screen" }, h("div", { class: "boot-spinner", role: "progressbar" })));
  try {
    await bootstrap();
  } catch (error) {
    replace(
      root,
      h(
        "div",
        { class: "auth-shell" },
        h(
          "div",
          { class: "auth-card" },
          h("h1", { class: "auth-headline" }, "Console unavailable"),
          h("p", { class: "auth-sub" }, error.message ?? "The API did not respond."),
          h(
            "button",
            { type: "button", class: "md-btn md-btn--filled", onclick: () => start() },
            icon("refresh", 18),
            "Retry",
          ),
        ),
      ),
    );
    return;
  }

  root.setAttribute("aria-busy", "false");

  if (!state.user) {
    renderAuth(root, { onSignedIn: () => start() });
    return;
  }

  if (window.location.hash.startsWith("#/users") && state.user.role !== "admin") {
    window.location.hash = "#/overview";
  }

  renderShell();
  window.location.hash ||= "#/overview";
  await mount(currentRouteId());
}

window.addEventListener("hashchange", () => {
  if (state.user) void mount(currentRouteId());
});

void start();
