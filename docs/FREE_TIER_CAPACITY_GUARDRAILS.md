# Meeting MoM V2 — Free-tier capacity and fail-closed requirements

Status: quota guard code and migrations are implemented on the feature branch and the separate staging Worker is deployed without a public hostname. Account-wide D1 monitor credentials and Access activation are still pending; production activation remains blocked.

## Non-negotiable billing policy

- Remain on Cloudflare Free and other genuinely free services only.
- Do not enable a paid plan, paid add-on, paid email provider, or paid API.
- Do not create a Google OAuth Web client ID. Use Cloudflare Access email one-time PIN (OTP) for authentication.
- Do not switch production from Google Drive to R2 until end-to-end tests pass and the free-tier controls are verified.
- If a limit is reached or usage cannot be measured reliably, fail closed: stop new work rather than risk paid usage.
- Never automatically upgrade, add billing, or silently fall back to a paid service.

## Registration capacity

- Maximum application registrations: 50 distinct user identities.
- Permit the 50th registration; atomically reject any subsequent registration once 50 active registered accounts exist.
- Registration rejection message: "Registrations are temporarily closed. We have reached the current free-plan capacity. Please check again later."
- Existing registered users may continue to authenticate and use the application subject to other service limits.
- Reopening registration requires an administrator action after a registered account is removed/deactivated and capacity is available. Never auto-delete accounts to free seats.
- Enforce the cap server-side with a transactional/atomic D1 operation; never rely on a client-side counter.
- Cloudflare Access Free has a 50-user ceiling. Configure Access and application registration consistently so the application does not attempt to admit user 51.

## Authentication and sessions

- Cloudflare Access email OTP; no Google OAuth client and no separate email-verification provider.
- Validate the Cloudflare Access JWT on the Worker using the configured Access team issuer and application audience. Do not trust user-supplied email or identity headers without JWT verification.
- Store an opaque, hashed application session in D1.
- Enforce one active application session per user. A new successful login revokes the previous session; the previous browser/device must authenticate again.
- This is one active browser session, not reliable physical-hardware identification.
- Keep user records, meeting metadata, actions, outputs and object keys tenant-scoped. Every query and R2 key must be bound to the authenticated user.

## D1 account storage guard

- Cloudflare Workers Free D1 storage allowance is 5 GB total per account, across all D1 databases.
- Application hard-stop threshold: 4.8 GB account-wide, leaving 0.2 GB reserve.
- Usage measurement must include every D1 database in the Cloudflare account, not merely the database bound to this Worker.
- Implement a reliable account-wide measurement/monitor (for example, a scheduled account API check using a narrowly scoped Cloudflare API token stored only as a secret). If account-wide usage cannot be retrieved or the measurement is stale/unavailable, fail closed for storage-increasing operations.
- At or above 4.8 GB, block registrations, new uploads, processing submissions, and other storage-increasing writes. Preserve read-only access where D1 remains available.
- User-facing popup: "D1 storage limit has been reached. New registrations, uploads and processing have been temporarily paused to protect the free-plan limit. Existing records are available in read-only mode."
- Provide an admin-only recovery path after usage is reduced and re-measured below the threshold. Never upgrade automatically.
- Also handle Cloudflare's daily D1 row-read and row-write free limits: on limit errors, stop retries and show a temporary service-limit message until the documented reset; do not upgrade.

## Other free-tier controls

- R2: application storage ceiling 9 GB; monthly Class A ceiling 700,000; monthly Class B ceiling 7,000,000. The Worker measures the bound bucket every 6 hours and reserves app and processor-side Class A/B operations in D1. It fails closed when snapshots are missing or stale. R2 storage is GB-month, not a monthly upload allowance.
- Workers Free: app-level hard ceiling 90,000 counted operations/day and 10 ms CPU/invocation. This does not measure requests to other Workers in the Cloudflare account; verify account-wide usage separately. On app meter exhaustion, stop/reject new work; do not upgrade.
- Cloudflare Access: 50 users maximum.
- GitHub Actions: retain the public repository and current workflow strategy; preserve the existing processor baseline and test gates.
- Existing Google Drive backend remains the production default/fallback until the R2 upload-to-processing-to-output round trip and all controls pass.

## User-facing behavior

- Distinguish registration-capacity pause, D1-storage pause, daily D1 query-limit pause, and other service limits.
- Never show a generic success message if an operation was blocked.
- Existing records should be readable during a write pause where technically possible.
- Show the specific stop reason, whether existing records remain available, and that no paid upgrade will be performed.

## Release gates

1. Access OTP authentication and JWT validation tested.
2. Atomic 50-user cap and registration pause tested under concurrent registration attempts.
3. Single-active-session revocation tested.
4. Tenant isolation tested across users for D1 queries, R2 object keys, meeting history and exports.
5. Account-wide D1 usage monitor tested with multiple D1 databases and stale/error cases; the staging Worker currently fails closed because its D1 Read API token has not yet been installed.
6. D1 4.8 GB hard stop and read-only behavior tested.
7. R2 and Workers usage stop controls tested.
8. Guest upload links continue to work without exposing authenticated user data.
9. Existing production regression and processor baseline tests remain passing.
10. End-to-end R2 processing tested before any production backend switch.

Until all release gates pass, keep the current production path and do not merge/deploy the new multi-user system.
