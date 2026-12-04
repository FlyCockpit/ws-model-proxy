# Sitemap

Routes of the web app (`apps/web/src/routes/`).
Navigation lives in `apps/web/src/lib/nav-items.ts`; signed-in pages render inside the app frame
(`routes/$lang/_auth/_app.tsx`, `components/app-frame.tsx`).

Only indexable content pages belong in `apps/server/src/seo.ts` `PUBLIC_PATHS` for `/sitemap.xml`
and `/llms.txt` (the locale root); auth and MCP routes are intentionally excluded.

> Every URL is prefixed with a locale segment: `/{lang}/...`, where `{lang}` is one of the
> supported BCP 47 tags (`en-US`, `es-MX`). Visiting an unprefixed path or an unknown locale
> redirects to `/${DEFAULT_LOCALE}/...`.

## Public Routes

| Path | Description |
|------|-------------|
| `/` | Redirects to `/{lang}`. |
| `/{lang}/` | Landing. Signed-in people go to Overview (or Get started until onboarding is done). |
| `/{lang}/login` | Sign in (email/password, optional two-factor; "Forgot password?" when SMTP is configured). |
| `/{lang}/signup` | Sign up. In production, the first account becomes admin only if its email matches `ADMIN_EMAIL` after trimming whitespace and lowercasing; other public accounts are users and follow the sign-up setting (or a valid share invite). |
| `/{lang}/verify-email` | Verify email (only when SMTP is configured). |
| `/{lang}/forgot-password` | Request a password-reset link by email (signed-out only; reset needs SMTP, otherwise the page says so). Always answers "if an account exists, we sent a link". |
| `/{lang}/reset-password` | Landing page for the emailed reset link (`?token=` or `?error=INVALID_TOKEN`): new password and confirmation, invalid/expired link offers a new one; success goes to sign in and signs the account out everywhere. |
| `/{lang}/mcp-login` | Agent sign-in for OAuth (feature-gated by `WMP_MCP_ENABLED`; not in SEO). |
| `/{lang}/mcp-consent` | OAuth consent: Cockpit Code gets model-only pool/expiry approval; MCP clients get required read, optional fine scopes within the OAuth ceiling, all owned nodes or a selected list, and the client's redirect host (feature-gated; not in SEO). |

## Authenticated Routes

All require an active session (`_auth` layout).

| Path | Description |
|------|-------------|
| `/{lang}/welcome` | Get started stepper (`?step=node\|runtime\|pool\|agent\|apiKey`, each skippable): add a node (enrollment one-liner with countdown, New code, node turns green when it connects), your runtimes (New runtime from a preset or an always-on runtime), create a pool from a served model (callable ID), connect an agent (MCP URL, OAuth, agent token, first prompt), create an API key (base URL, curl). A first sign-in lands here from the Overview; Skip setup / Finish end getting started. |
| `/{lang}/device` | Device login: type a code (never prefilled from the URL), review Cockpit Code and its self-reported machine, model-only access, pools and expiry, then approve or deny. Sign-in and required 2FA return here. |
| `/{lang}/overview` | KPIs (requests, errors, p95, TTFT, queue wait, cloud share; agent tests excluded), Needs-you list, nodes strip, pool cards with sparklines, getting-started checklist (each item opens its Welcome step) until done. |
| `/{lang}/models` | Every callable ID you may use (own pools and pools shared with you with can use): `owner/pool` and, where cloud mode covers you, `owner/pool:external`; type, status, base URL, copy buttons and snippets. |
| `/{lang}/test` | Test a callable ID or one of your served models directly (web only): chat, embeddings, transcription, live speech-to-text mic panel. `?target=` preselects a callable ID or `runtime:<runtimeId>:<model>` (the Models page's Test links). |
| `/{lang}/pools` | Pool cards (flow strip, health, sparkline, cloud badge), pools shared with you, New pool sheet. |
| `/{lang}/pools/{poolId}` | Pool overview: stats, members (local, contributed, cloud in order) with load and status, call snippet, hardware it runs on, name and description. |
| `/{lang}/pools/{poolId}/routing` | Priority class, pool cap, kept slots, borrowing, only my own hardware. |
| `/{lang}/pools/{poolId}/cloud` | Cloud mode (off / for me / for me and people I share with), cloud members order, embedding contract, paid warm protection, own-key consent, history. |
| `/{lang}/pools/{poolId}/media` | Sidecar pools per input (images, audio, video): pool picker, prompt, limits, pipeline strip. |
| `/{lang}/pools/{poolId}/aliases` | Model-name aliases pointing at this pool (for harnesses with hard-coded model names): name, key scope (all keys or one key), unusable badge, Remove, add form. Yours only; never grants access. |
| `/{lang}/pools/{poolId}/sharing` | Shares (email, can use / can contribute, priority class, monthly cap, protection) and contributed members by person. |
| `/{lang}/pools/{poolId}/advanced` | Automatic settings with overrides (max wait, context ceiling and margin, affinity, warm protection, API adaptation, attachments, transcription fallback), metric routing rules (read-only, Delete per rule), danger zone. |
| `/{lang}/runtimes` | Runtimes grouped by node (always-on and instances of startable ones), not running, Needs you, detected-servers banner. |
| `/{lang}/runtimes/new` | New runtime: preset picker (detected server, vLLM, vLLM speech-to-text, vLLM embeddings, SGLang, llama.cpp, Ollama service, systemd unit, Docker Compose), then the definition form. |
| `/{lang}/runtimes/{runtimeId}` | Runtime overview: instances (phase, nodes, KV meter, slots, waiting, restart window), Start (node picker, preview, confirm), Stop, Restart, Mark as stopped, Release resources (person only; review agent release requests), served models, metrics by version, sharing. |
| `/{lang}/runtimes/{runtimeId}/definition` | Definition form and raw JSON, version history with notes and diffs, agent-written badges, applies-live vs needs-restart hints. |
| `/{lang}/runtimes/{runtimeId}/advanced` | Limits and advanced settings (automatic / override), metrics reader, restart settings, request compatibility (unknown-field policy, semantic fields allowed to drop, rewrite rules, header modes, extras, response shaping; Save / Reset to automatic) and what the engine accepts (described API paths, learned fixes, stripped headers, Forget what was learned). |
| `/{lang}/profiles` | Profiles: nodes, items, satisfied, pins outdated, Apply. |
| `/{lang}/profiles/{profileId}` | Profile editor (nodes with hold lines, pinned items, Update pins), delete, and Apply → preview → Confirm. |
| `/{lang}/nodes` | Node cards (online, trust, hold, temporary, hardware, free memory, runtimes), Add node dialog (multi-use, labels, temporary), install codes, fabrics. |
| `/{lang}/nodes/{nodeId}` | Hardware (effective with sources, declaration incl. reserved memory), trust card (Lower to Relay only; raise with `wsmp trust full` on the node), hold, temporary, labels, port range, command lifetime, fabric memberships, node metric commands, secrets (write-only), file roots (read-only, with their source; set with `wsmp config set-file-roots` on the node), what runs here and detected servers, logins, activity, Replace, delete. |
| `/{lang}/terminals` | Browser terminals (Full-control nodes), commands agents queued for you (Run / Dismiss), interactive steps waiting for you. |
| `/{lang}/providers` | Provider accounts with this month's spend against the monthly cap, health; add account. |
| `/{lang}/providers/{accountId}` | Key (replace/revoke), models (enable, type, pricing), monthly cap, data collection, usage. |
| `/{lang}/access` | Redirects to `/{lang}/access/api-keys`. |
| `/{lang}/access/apps` | Connected model-API apps: client, self-reported machine, pools, dates and confirmed revocation; empty state has Cockpit Code login commands and instance copy buttons. |
| `/{lang}/access/api-keys` | API keys (all pools or selected pools), expiry, base URL and example. |
| `/{lang}/access/agents` | MCP URL, OAuth connections (edit access: permissions and allowed nodes, disconnect), agent tokens (permissions, allowed nodes, expiry; edit access). |
| `/{lang}/access/shares` | Shares you made and shares you received; your own-key choice for shared pools; share a pool or a runtime definition by e-mail (a direct share only to a verified mailbox, otherwise an invite link shown once without SMTP); runtime definitions you share; pending pool and runtime invites (resend, withdraw). |
| `/{lang}/access/contributions` | Pools you may contribute to (add a served model), what you contribute, runtime definitions shared with you (fork). |
| `/{lang}/activity` | Metrics explorer: scope (pool / runtime / version / node), metric, range and step, compare versions. |
| `/{lang}/activity/requests` | Request log with filters and delete. |
| `/{lang}/activity/commands` | Command log: commands agents and people ran on your nodes (state incl. interrupted, program, who), live output and cancel. |
| `/{lang}/settings` | Profile, locale, alert e-mails. |
| `/{lang}/settings/security` | Password and two-factor authentication. |

## Admin Routes

Gated by the `admin` layout; non-admins see a 404.

| Path | Description |
|------|-------------|
| `/{lang}/admin` | Admin overview. |
| `/{lang}/admin/users` | Invite, role, archive, remove. |
| `/{lang}/admin/observability` | Every node, runtime, pool and the request log across accounts. |
| `/{lang}/admin/settings` | Sign-up, forced 2FA, Device login (browser login keeps working when off), media retention and attachment cap. |

## Removed (no redirects)

`/dashboard`, `/dashboard/chat-test`, `/dashboard/clis`, `/dashboard/deployments`,
`/dashboard/terminals`, `/dashboard/cli-tokens`, `/dashboard/api-tokens`,
`/dashboard/cloud-providers`, `/dashboard/pools/**` (incl. `new`, `fallback`, `limits`,
`settings`), `/dashboard/runtimes`, `/dashboard/request-log`, `/settings/mcp`, `/admin/devices`,
the former standalone CLI device flow (the current `/device` is model-API login only).

## Navigation

- Desktop sidebar: Overview · Models · Pools · Runtimes · Profiles · Nodes · Providers · Access ·
  Activity; footer: Terminals (badge: queued agent commands and Needs you), Settings, Admin
  (admins). Every item has a one-line hint.
- Mobile: the existing `BottomNav` with Overview · Models · Pools · Runtimes · More (sheet with the
  rest, Needs-you badge on More).

47 pages: 8 public (plus the `/` redirect), 35 signed-in (plus the `/access` redirect), 4 admin.


## Notes

- Keep this file updated as pages are added or removed.
- The `_auth` layout also enforces mandatory 2FA setup when forced 2FA is on (a signed-in read
  answers FORBIDDEN until the person enrolls).
- The `admin` layout returns 404 for non-admins; do not add admin links visible to everyone.
- Client-side links keep the locale segment: `<Link to="/$lang/overview" params={{ lang }} />`.
