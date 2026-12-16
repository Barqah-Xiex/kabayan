# SECURITY - KABAYAN

## Implemented

- **Authentication:** email+password, scrypt (N=16384, r=8, p=1),
  `crypto.timingSafeEqual` comparison. Session tokens are 32-byte random
  hex in `storage/system/sessions.json` with 30-day expiry; Bearer auth only
  (no cookies → no CSRF surface).
- **Authorization:** user ids are server-generated; every storage path is
  derived from the authenticated user id. `safeSegment()` whitelists path
  segments (`[a-zA-Z0-9_-]`) - path traversal is impossible by construction.
  Ownership is checked in the service layer on every record access.
- **Filesystem:** all storage files written `0600`; writes are atomic
  (tmp+rename) so no partial/corrupt reads; oversized writes (>5 MB) refused.
- **Secrets:** server provider key lives only in `.env` (gitignored).
  Per-user Brainxiex API keys (obtained via OAuth `apikey` scope or
  manual entry) are stored in each user's `profile.json` - file mode
  `0600`, never returned by any API endpoint (`apikey-status` exposes
  only `hasKey`/`source`). Password hashes (never plaintext) also live
  in `profile.json`.
- **Rate limiting:** per-IP on register/login, per-user on chat.
- **Input validation:** 2 MB body cap, email regex, password ≥ 8 chars,
  message ≤ 20k chars, field length caps on titles/models/memory content.
- **Tool safety:** schema-validated args, per-tool timeouts, no shell/exec
  tool, `fetch_url` restricted to http(s) with 20 KB output cap.
- **Audit:** every tool call appended to `storage/system/audit.jsonl`.

## Not yet implemented (Phase 6)

- HTTPS termination (deploy behind a TLS proxy).
- Security headers (CSP, etc.) on static responses.
- Per-user quota enforcement from provider usage data (usage is recorded
  to `usage.json`; limits not yet enforced).
- Confirmation gate for destructive tools (required before adding
  file/git/terminal tools).
- Sandboxed code execution (no code-exec tool exists - by design).
- Session rotation on privilege changes.

## Rules for future tools

Any tool touching filesystem, shell, network writes, or user data must:
1. Declare a `permission` level gated by user confirmation.
2. Validate all arguments; never interpolate into shell commands.
3. Run sandboxed with resource limits.
4. Produce an audit entry (automatic via the runtime).
