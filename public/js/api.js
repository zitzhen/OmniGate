/** Thin JSON client for the console API. */

async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const message = payload?.error?.message ?? `Request failed with HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.error?.code ?? null;
    throw error;
  }
  return payload;
}

export const api = {
  // session
  config: () => request("/api/auth/config"),
  me: () => request("/api/auth/me"),
  login: (email, password) => request("/api/auth/login", { method: "POST", body: { email, password } }),
  register: (email, password) => request("/api/auth/register", { method: "POST", body: { email, password } }),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  changePassword: (currentPassword, newPassword) =>
    request("/api/auth/password", { method: "POST", body: { currentPassword, newPassword } }),

  // account
  account: () => request("/api/account"),
  dailyUsage: (days = 14) => request(`/api/usage/daily?days=${days}`),
  recentUsage: (limit = 15) => request(`/api/usage/recent?limit=${limit}`),

  // keys
  listKeys: () => request("/api/keys"),
  createKey: (body) => request("/api/keys", { method: "POST", body }),
  revokeKey: (id) => request(`/api/keys/${id}/revoke`, { method: "POST" }),
  deleteKey: (id) => request(`/api/keys/${id}`, { method: "DELETE" }),

  // upstreams
  listUpstreams: () => request("/api/upstreams"),
  createUpstream: (body) => request("/api/upstreams", { method: "POST", body }),
  updateUpstream: (id, body) => request(`/api/upstreams/${id}`, { method: "PATCH", body }),
  deleteUpstream: (id) => request(`/api/upstreams/${id}`, { method: "DELETE" }),
  testUpstream: (id) => request(`/api/upstreams/${id}/test`, { method: "POST" }),

  // admin
  listUsers: () => request("/api/admin/users"),
  createUser: (body) => request("/api/admin/users", { method: "POST", body }),
  updateUser: (id, body) => request(`/api/admin/users/${id}`, { method: "PATCH", body }),

  // workbuddy
  listWorkBuddyAccounts: () => request("/api/workbuddy/accounts"),
  importWorkBuddyAccount: (body) => request("/api/workbuddy/accounts", { method: "POST", body }),
  deleteWorkBuddyAccount: (id) => request(`/api/workbuddy/accounts/${id}`, { method: "DELETE" }),
  setWorkBuddyAccountEnabled: (id, enabled) =>
    request(`/api/workbuddy/accounts/${id}/enabled`, { method: "POST", body: { enabled } }),
  workbuddyLoginStart: (region) => request("/api/workbuddy/login/start", { method: "POST", body: { region } }),
  workbuddyLoginPoll: (state) => request(`/api/workbuddy/login/poll?state=${encodeURIComponent(state)}`),
  workbuddyCatalog: (region) => request(`/api/workbuddy/catalog?region=${encodeURIComponent(region)}`),
  workbuddyCheckin: (id) => request(`/api/workbuddy/accounts/${id}/checkin`, { method: "POST" }),
};
