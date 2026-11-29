/** Shared application state: bootstrap config and the signed-in user. */

import { api } from "./api.js";

export const state = {
  config: { appName: "OmniGate", signupOpen: true, setupRequired: false, minPasswordLength: 8 },
  user: null,
};

export async function bootstrap() {
  const [config, me] = await Promise.all([api.config(), api.me()]);
  state.config = { ...state.config, ...config };
  state.user = me?.user ?? null;
  return state;
}

export async function refreshUser() {
  const me = await api.me();
  state.user = me?.user ?? null;
  return state.user;
}
