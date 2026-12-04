# Model API login with Cockpit Code

Connect Cockpit Code to your WS Model Proxy instance without copying an API key:

```sh
cockpit-code login wsmp https://models.example.com
```

In the TUI, use `/login wsmp https://models.example.com`. Confirm the exact instance
origin before opening the browser. HTTPS is required except for local loopback hosts.
Each login creates a separate grant. API keys continue to work independently.

## Discovery and client

`GET <origin>/.well-known/wsmp-model-api` is the model-login discovery document
(`Cache-Control: no-store`). It identifies `service: "wsmp-model-api"`, `version: 1`,
`origin`, `modelApiBaseUrl` (`<origin>/v1`), and an `oauth` object with:

- `issuer`: `<origin>/api/auth`.
- `authorizationServerMetadataUrl`:
  `<origin>/.well-known/oauth-authorization-server/api/auth`.
- `clientId`: `cockpit-code`.
- `resource`: `<origin>/v1`.
- `scopes`: `models:invoke`, `offline_access`.
- `loopbackRedirectPath`: `/callback`.
- `deviceAuthorization`: whether the admin allows device login.
- `verificationUri`: `<origin>/device` (redirects to the localized web page).

When OAuth is off (`WMP_MCP_ENABLED=false`), the document is still served but
`oauth` is `null`; use an API key instead. `/.well-known/wsmp` remains the frozen
node-enrollment document; do not use it for model login. Refuse redirects for the
model-login discovery request, check the service/version and exact normalized origin,
and require the metadata issuer and every endpoint used to belong to that origin.
Ignore unknown fields; a newer document version requires updating Cockpit Code.

The RFC 8414 metadata is the source of authorization, token, revocation, and device
endpoints. The built-in `cockpit-code` client is public, uses no client secret, and
requires PKCE S256 for browser authorization. It is seeded by the server; clients
must not dynamically register it. Its only scopes are `models:invoke offline_access`,
and requests must carry exactly the resource `<origin>/v1`.

`models:invoke` permits all model API routes, including listing callable models,
chat, responses, embeddings, audio, messages, files and realtime, within the grant's
pool restrictions. It grants no nodes, settings, dashboard or MCP access. MCP tokens
cannot call `/v1`, and model tokens cannot call `/mcp`. Dynamic/CIMD clients cannot
request this model scope or resource.

## Browser login and consent

On a machine with a browser, login uses authorization code + PKCE S256 and a random
`state`. The callback is `http://127.0.0.1:<port>/callback` or
`http://[::1]:<port>/callback`; only the port may vary. `localhost`, other paths,
query strings and fragments are not allowed. The loopback listener accepts one
callback, checks state and issuer, and closes; login times out after five minutes.

Sign in to the instance, with two-factor authentication when required. Consent is
shown for every Cockpit Code login. Check the client and the machine name, which is
**reported by the device, not verified**. An absent name appears as Unknown machine.
Choose:

- All pools you can call, now and later, or selected pools (at least one).
- Grant expiry: 7, 30, **90 (default)**, or 365 days. There is no never-expire choice.

Approve only a login you started. Deny returns an access-denied response to the
client. Pool choices include owned pools and pools shared with you with permission
to use them, just as for an API key. Direct TEST targets are not available through
this grant. The same pool resolution, limits and request accounting apply as for
API keys; an alias does not broaden pool access.

## Device login

The approval page calls this “login with a code.”

Use `cockpit-code login wsmp <origin> --device` (or `/login wsmp <origin> --device`
in the TUI) for SSH/headless use, or to force approval from another device.

1. The client posts `client_id=cockpit-code`, `scope=models:invoke offline_access`,
   `resource=<origin>/v1`, and optional `machine_name` to the discovered device
   authorization endpoint (`/api/auth/device/code`).
2. Open the verification URL yourself, sign in, and **type the code** displayed by
   your terminal. Eight characters are shown as `XXXX-XXXX`; either case, pasted
   codes, and codes without the dash work. The page never prefills a code from a
   URL, and the response has no `verification_uri_complete`.
3. Review the same client, machine, model-only permissions, pools and expiry as in
   browser login. Approve or deny, then return to your terminal; the tab can close.

Codes expire after ten minutes and can be redeemed once. Wrong codes count toward
the attempt limit. An expired code requires starting login again on the device;
a used code cannot be reused. Approval is tied to a signed-in human (including
required 2FA) and the first user who looks up the code. Never put codes or tokens
in URLs, logs, journals or transcripts.

The client polls `/api/auth/oauth2/token` using
`grant_type=urn:ietf:params:oauth:grant-type:device_code` and the opaque `device_code`.
The initial polling interval is five seconds. `authorization_pending` means wait;
`slow_down` adds five seconds to subsequent intervals. Stop on `access_denied`,
`expired_token`, or `invalid_grant`.

Device login is enabled by default **only for Cockpit Code**. An administrator can
turn off **Admin → Settings → Device login** (`deviceLoginEnabled`). New device
requests and approvals are refused, discovery reports `deviceAuthorization: false`,
and the page explains the next step: on a machine with a browser, run login without
`--device`. Browser login continues to work. Turning the switch off does not revoke
existing grants; use Connected apps for revocation.

## Tokens, expiry and revocation

Access tokens last at most **ten minutes** (`expires_in: 600`) and have the exact
`<origin>/v1` audience. Send `Authorization: Bearer <access_token>` to model routes;
`GET /v1/models` lists only pools the grant permits. Treat access tokens as opaque.

Refresh tokens rotate on every refresh. A retried refresh within a **30-second
retry window** returns the same response; reuse after that window revokes the
whole grant. Save the new refresh token before using its access token, and serialize
refresh across concurrent client sessions. A grant ends after **30 days without a
refresh**, or at its chosen expiry even with ongoing use. The MCP resource retains
its separate **72-hour** rolling refresh inactivity window.

On a model API 401, refresh once and retry once. A second 401 or refresh
`invalid_grant` means log in again; do not loop. Pool restrictions and grant expiry
are checked on requests, refresh and send boundaries.

**Access → Connected apps** (`/{lang}/access/apps`) lists client, self-reported
machine, pools, created, last used, and expiry. Revoke requires confirmation, ends
refresh immediately, stops model access on the next request, and terminates the
grant's realtime sessions. Client logout uses the discovered RFC 7009 revocation
endpoint with the refresh token and `client_id=cockpit-code`, then removes its
stored credentials. Password recovery, account ban/deletion and refresh reuse also
end grants. Revoking one login does not require revoking unrelated logins.

Tokens belong in Cockpit Code's credential store, not provider configuration. The
OS keychain is used on Windows/Linux when available; macOS and systems without a
keychain use the private file store (0600 file, 0700 directory, atomic writes).

## Rate limits and security

- Device authorization: **10 requests per ten minutes per IP**, returning 429 and
  `Retry-After` when limited.
- Human code entry: **10 wrong codes per ten minutes per IP and signed-in user**.
  Wait before retrying after a limit.
- Token requests use the existing OAuth limiter; device polling must additionally
  respect the interval and `slow_down` responses.

User-typed codes, explicit consent, short code lifetimes, single use and limits
reduce device-code phishing. A signed request authenticates the transaction, not
the reported machine name. Never approve a request just because that name looks
familiar. Review the exact origin, model-only permissions, selected pools and expiry.
Browser session, identity, CSRF and 2FA protections still apply to human approval.
