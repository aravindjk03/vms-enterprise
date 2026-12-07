# Integrations: setup

Every integration uses an open standard or a plain HTTP API, and each one is off until it is configured. A screen
whose integration is not set up says so; nothing pretends to have been sent or opened. Settings are environment
variables on the API server (see [`.example.env`](../../.example.env)) or screens in the console.

| Integration | Standard | Configure | Where it shows up |
|---|---|---|---|
| E-mail | SMTP (STARTTLS or implicit TLS) | `SMTP_URL`, or `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD`, and `SMTP_FROM` | Visit confirmations, host approvals and arrivals, technician assignments, password reset links |
| SMS | Twilio Messages API | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM` or `TWILIO_MESSAGING_SERVICE_SID` | The same events, for people with a phone number |
| Single sign-on | OpenID Connect (code flow + PKCE) | Administration → Single sign-on (per organization) | "Sign in with …" buttons on the sign-in page |
| Passkeys | WebAuthn / FIDO2 | `PUBLIC_BASE_URL` (or `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN`); HTTPS | Account menu → Passkeys; "Sign in with a passkey" |
| Documents | Encrypted storage (AES-256-GCM) | `DOCUMENT_ENCRYPTION_KEY`; optional `DOCUMENT_STORAGE=filesystem` + `DOCUMENT_STORAGE_DIR` | Document Repository; attachments on records |
| Gate barriers | Signed HTTPS webhook (HMAC-SHA256) | Gates & barriers → Add controller | Manual open from the gate desk; automatic open after a granted check-in |
| Assistant | Claude API | `ANTHROPIC_API_KEY` (optional `AI_MODEL`) | Ask the assistant |

## E-mail and SMS

Messages are written to the outbox in the same transaction as the event that causes them (a visit approved, a
visitor checked in) and delivered by the outbox worker (`OUTBOX_WORKER_ENABLED`, every 5 seconds by default).
Failed deliveries are retried with back-off; the attempts and the last error are listed under
**Administration → Notifications**, which also has a **Send test** button per channel. Without a configured channel
the message stays queued with the reason, and the screen shows the channel as not set up.

- Port 587 uses STARTTLS and refuses to send credentials over an unencrypted connection; use `SMTP_SECURE=true` for
  port 465.
- Phone numbers are stored in international form (`+1 313 555 0100`); the visitor form refuses numbers without a
  country code.
- Password reset by e-mail needs `PUBLIC_BASE_URL` (the link points there). Without it, reset requests are refused
  for everyone with the same answer, and administrators issue temporary passwords instead.

## Single sign-on (OpenID Connect)

Works with Microsoft Entra ID, Google Workspace, Okta, Keycloak, Auth0 and any OpenID Connect provider.

1. At the provider, register a web application with the redirect URI
   `https://<your console>/api/v1/auth/sso/callback` (the host of `PUBLIC_BASE_URL`).
2. In **Administration → Single sign-on**, add the provider: issuer URL, client ID, client secret, and optionally the
   e-mail domains it may vouch for. The secret is encrypted at rest and never shown again.
3. People sign in with the button on the sign-in page. Accounts are never created by sign-on: a person must already
   be a user, matched by a linked identity or by a verified e-mail address in an allowed domain. Locked or disabled
   accounts are refused, and the organization's two-step policy still applies.

## Passkeys

Users add a passkey from the account menu (current password required) and can then sign in with the device's screen
lock instead of a password. A passkey counts as two-step sign-in. The relying party is the host of
`PUBLIC_BASE_URL`; production refuses to guess it from the request. Passkeys need HTTPS (`localhost` works for tests).

## Documents

PDF, PNG, JPEG and WebP files up to 10 MB. The type is checked from the file's content, not its name. Each file is
encrypted before it is stored, bound to its tenant, so a file copied into another organization's record does not
decrypt. Keep `DOCUMENT_ENCRYPTION_KEY` safe and stable: without it stored files cannot be read.

## Gate barriers

See [GATE_CONTROLLERS.md](GATE_CONTROLLERS.md) for the request format, signature check and a sample controller.
A burst of gate events is queued (at most 4 handled at a time); a command older than 15 seconds is never sent, so a
backlog can never open a barrier late.

## Assistant

Answers questions about operations ("who is on site?", "what is waiting for me?") from the API's own read-only
endpoints, called as the signed-in user, so it sees exactly what that user could open on screen. Contact details are
removed before anything leaves the server; each user may ask 30 questions an hour; every question is audited.
