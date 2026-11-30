# OmniGate

> An OpenAI-compatible API gateway you self-host on Cloudflare Workers.
> No plugins. No client-side proxies. No changes to your code.

OmniGate turns any OpenAI-compatible backend — OpenAI, DeepSeek, OpenRouter,
or a reverse-proxied service like WorkBuddy — into a single standard OpenAI
endpoint. Point your existing OpenAI SDK at one base URL, keep using
`/v1/chat/completions` exactly as before, and OmniGate routes, authenticates
and meters every request behind the scenes.

## Why

The DSH ecosystem is full of plugins that reverse-proxy a third-party backend
and speak its own private protocol, which means every client has to install
that plugin before it can talk to the service. OmniGate removes that step:
requests arrive as standard OpenAI, get translated upstream, and come back as
standard OpenAI — so any client works on day one.

## Features

- **Standard OpenAI surface** — `/v1/chat/completions`, `/v1/completions`,
  `/v1/embeddings`, `/v1/models`, plus a generic relay for anything else.
- **WorkBuddy adapter** — WorkBuddy (CN and Global) has no public OpenAI API;
  OmniGate speaks its private `/v2/chat/completions` protocol on your behalf
  with the required client-impersonation headers, so any OpenAI client works
  without the `dsh-hyperworkbuddy` plugin.
- **Two WorkBuddy auth modes** — link an account via the official browser
  device-flow, or paste an access/refresh token directly.
- **Streaming, byte-for-byte** — SSE is forwarded untouched, with token usage
  scraped transparently so usage stays accurate.
- **Model routing** — `alias/model` pins a request to a specific upstream;
  slash-containing model ids (`anthropic/claude-3-5-sonnet`) pass through intact.
- **API keys** — mint `sk-og-…` keys in the console; only a SHA-256 hash is
  stored, and revocation is instant.
- **Multi-user console** — sign up, manage keys, upstreams and WorkBuddy
  accounts; the first account becomes the administrator.
- **Per-account usage** — request counts, token totals, daily buckets and a
  live request log, all tenant-isolated.
- **Material Design 3 console** — the browser UI is served from the same
  Worker, no separate frontend to deploy.
- **D1 for everything** — accounts, keys, upstreams, WorkBuddy credentials and
  usage live in a single Cloudflare D1 database.

## Quick start

### 1. Install

```bash
npm install
```

### 2. Create the D1 database

```bash
npx wrangler d1 create ominigate-db
```

Copy the printed `database_id` into `wrangler.jsonc` under `d1_databases`.

### 3. (Recommended) set an encryption secret

```bash
npx wrangler secret put SECRET
```

`SECRET` encrypts upstream credentials at rest. If you skip this, a random key
is generated and kept in D1, but credentials cannot then be re-read if the
database is restored elsewhere.

### 4. Deploy

```bash
npm run deploy
```

Open the printed URL. The first account you register becomes the
administrator.

### 5. Configure an upstream and call it

In the console, add an upstream (e.g. `https://api.openai.com` with your key,
or `https://your-workbuddy-proxy.example.com/v1`). Then:

```bash
export OMNIGATE_KEY=sk-og-...   # from the "API keys" page

curl "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $OMNIGATE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'
```

Or with any OpenAI SDK:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-worker.example.com/v1",
  apiKey: process.env.OMNIGATE_KEY,
});

const reply = await client.chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Hello" }],
});
```

## WorkBuddy

WorkBuddy (CN) and WorkBuddy AI (Global) expose **no public OpenAI API** — they
speak a private protocol at `POST /v2/chat/completions` that is gated by
client-impersonation headers and only accepts streaming. OmniGate replicates
that protocol so a standard OpenAI client can use WorkBuddy without installing
the `dsh-hyperworkbuddy` plugin.

### Two ways to connect an account

1. **Link via browser (device flow)** — on the console's **WorkBuddy** page,
   click *Link CN account* or *Link Global account*. OmniGate requests an
   authorization URL, opens it in your browser, and polls until you finish
   signing in, then stores the resulting `accessToken` + `refreshToken`.

2. **Paste an access token** — click *Import token*, choose the region, and
   paste an `accessToken` (and optional `refreshToken`). The uid is decoded
   from the token's JWT when not supplied.

Accounts are stored per OmniGate user, encrypted with AES-GCM using the
`SECRET` binding, and are never returned to the browser after creation.

### Routing WorkBuddy traffic

1. On the **Upstreams** page, add an upstream with type **WorkBuddy** (alias
   `workbuddy` for CN, `workbuddy-ai` for Global) and make it the default, or
   pin an API key to it.
2. Configure at least one WorkBuddy account for that region.
3. Requests to that upstream are rewritten to the private protocol (with
   `stream` forced on, `developer`→`system`, channel-phrase neutralization, and
   the full impersonation header set) and the streamed reply is relayed back as
   standard OpenAI SSE. `GET /v1/models` serves the account's live catalogue
   from the private `/v3/config`.

> **Disclaimer** — WorkBuddy's private interface is unofficial and subject to
> change or account-level blocking. Use only your own account and respect its
> terms of service.

## How it works

```
client ── OpenAI ──▶ OmniGate ──▶ upstream (OpenAI-compatible)
  ▲                      │
  └──── OpenAI ◀─────────┘   (JSON or SSE, relayed byte-for-byte)
```

1. A request arrives at `/v1/*` with a `sk-og-…` key.
2. The key is hashed and looked up; its owner and upstream are resolved.
3. `alias/model` prefixes route to another upstream when one exists.
4. The body is forwarded (with `stream_options.include_usage` added on streams
   so usage stays measurable).
5. The response is relayed; usage is recorded asynchronously.

## Configuration

| Setting | Where | Purpose |
| --- | --- | --- |
| `DB` | `wrangler.jsonc` | D1 database |
| `SECRET` | `wrangler secret` | Encrypts upstream credentials |
| `ALLOW_SIGNUP` | `wrangler.jsonc` `vars` | `"false"` closes public registration |
| `APP_NAME` | `wrangler.jsonc` `vars` | Console branding |

## Local development

```bash
npm run db:migrate:local   # apply migrations to the local D1
npm run dev                # start the Worker + console
npm test                   # run the test suite
npm run typecheck
```

## Project layout

```
migrations/          D1 schema (initial + WorkBuddy accounts)
public/              Material Design console (no build step)
  index.html         console shell
  app.css            M3 design tokens & components
  js/                console application (incl. WorkBuddy page)
src/
  index.ts           Worker entrypoint (routing, CORS, errors)
  types.ts           bindings & shared row types
  lib/               crypto, auth, keys, http, settings, usage
  gateway/           upstream resolution, proxy, SSE passthrough
    workbuddy/       WorkBuddy client, variants, accounts, dispatch
  routes/            /v1, /api (auth, keys, upstreams, admin, workbuddy)
test/                vitest suite (runs against D1 + mocked upstreams)
```

## License

[AGPL-3.0-or-later](LICENSE)

OmniGate is free software: you can use, study, share and modify it, and any
network-accessible derivative must likewise be offered under the AGPL.
