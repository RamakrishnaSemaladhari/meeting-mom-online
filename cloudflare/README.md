# Meeting MoM Cloudflare gateway

The shared-upload Worker and D1 schema are in this directory. Follow [the R2 migration guide](../docs/R2_MIGRATION.md) for account setup, bindings, secrets, and activation.

## V2 account portal

- The deployment is split: `meeting-mom-v2-staging` is the authenticated portal Worker; `meeting-mom-v2-upload` is the public guest-upload Worker. The portal points share links to the guest Worker. Keep both `workers.dev` hostnames disabled until secrets and Access are configured.
- Set Worker variables `ACCESS_TEAM_DOMAIN` (team domain host, without scheme) and `ACCESS_AUD` (the Access application audience tag).
- On the portal Worker, configure `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and secret `CF_ACCOUNT_API_TOKEN` (account-scoped D1 Read only).
- On the guest Worker, configure secrets `PROCESSOR_TOKEN` and `GITHUB_TOKEN`. Configure matching GitHub Actions secret `MEETING_MOM_PROCESSOR_TOKEN` and repository variable `MEETING_MOM_GATEWAY=https://meeting-mom-v2-upload.kingramakrishna.workers.dev`.
- Set portal Worker variable `GUEST_UPLOAD_BASE_URL` to the same guest Worker URL.
- The portal supports tenant-scoped meeting listings, user-owned guest upload links, external link-only references, manifests and sequential individual artifact downloads.
- Apply D1 migrations in order: base `schema.sql`, then `0002_data_portability.sql`, `0003_auth_sessions.sql`, `0004_artifact_index.sql`, `0005_free_tier_guard.sql`, and `0006_d1_reservations.sql`, and `0008_persistent_meeting_calendar.sql`, then `0009_calendar_provider_connections.sql`.
- Completed R2 processor runs index all objects under their meeting prefix. The Worker reserves R2 Class A/B operations and enforces a daily application request ceiling. Processor-side R2 calls reserve against the same monthly counters. The index is tenant-owned through the original meeting record. Existing legacy Drive records are not automatically imported into this D1 index.

## Current implementation boundaries

- External provider URLs are references only; private files are not fetched. Direct Google Drive/OneDrive/Dropbox transfer requires separate provider authorization and is not part of this release.
- Export-all downloads the JSON manifest and each indexed artifact sequentially; it does not create a ZIP archive.
- Import/restore is not yet implemented. Do not describe this portal as a complete backup/restore product until import validation and round-trip tests exist.
- The account-wide D1 monitor requires the `CF_ACCOUNT_API_TOKEN` Worker secret with account-scoped D1 Read permission and the `CF_ACCOUNT_ID` variable. A scheduled monitor refreshes all account D1 database sizes and this bucket's R2 bytes every 6 hours. Missing/stale snapshots fail closed. The app reserves 700,000 Class A and 7,000,000 Class B operations monthly, a 9 GB R2 storage ceiling, a 90,000 daily app request ceiling, 4.5 million estimated D1 row reads/day and 90,000 estimated D1 row writes/day. D1 write estimates are conservatively retained in a reservation ledger rather than silently released. These app limits do not observe other Workers or other account traffic; do not claim they guarantee zero account-wide charges. Confirm Free plan and account-wide usage in the dashboard before activation.
- Google Drive remains the production default. Do not change `STORAGE_BACKEND` or deploy this Worker until the release gates pass.


## Local-first recorder and calendar preparation (isolated development branch)

The recorder/calendar work is being developed on `feature/local-first-recorder-calendar`. It must not be deployed or merged until the isolated implementation and release checks are approved.

### User experience requirements

- On app open, greet the signed-in user by display name when available: “Hi there, [Name]! What meeting would you like to organise today?”
- Offer manual meeting creation, calendar import, and continuation of a prior meeting.
- Calendar-derived fields are suggestions, not silently trusted data. Show title, organiser, attendees, date/time/time zone, venue or meeting link, agenda/description, and available department/organisation information for user review. Do not infer missing departments.
- Support Outlook/Microsoft 365 through Microsoft Graph with delegated, read-only calendar access. OAuth client registration, redirect URI, consent, and secure token storage are deployment prerequisites; do not embed client secrets in browser code.
- Support .ics import as a portable fallback. A normal browser cannot enumerate arbitrary private phone calendars; direct native calendar access requires a supported installed app or OS integration.
- Schedule reminders at T-5 minutes and T-1 minute. At T-1, navigate/focus the prepared meeting only where the platform permits; otherwise show a notification linking to the ready-to-record screen. Browser/OS policies may prevent forced foreground opening, so notification fallback is mandatory.
- Recording is strictly user initiated. Request microphone access only after an explicit Start Recording click. Calendar events and reminders must never invoke the microphone or start recording.

### Local-first recording requirements

- One-time device setup asks for a recording folder where the File System Access API is supported. Store the directory handle in IndexedDB and re-check permission when needed. A folder control beside Save lets the user change the destination.
- Persist short audio chunks locally as they are produced; maintain an IndexedDB recovery queue when folder access is unavailable. Request persistent storage where supported and show storage/quota warnings.
- Upload chunks to private R2 independently in the background. Use authenticated upload sessions, fixed-size/indexed chunks, idempotent chunk IDs, checksums, resumable status, and final object verification. Network failure must not stop local recording.
- Keep the local recording even after successful online upload. Show distinct states for recording, local save, online upload, interrupted upload, and verified online copy.
- Optional location metadata must be separately permissioned and non-blocking; record coordinates, accuracy, and capture time only when granted. Never fabricate location.
- Preserve Google Drive as the existing default/fallback until R2 recorder processing is proven and explicitly enabled.

### Calendar/reminder privacy and reliability

- Request only the calendar scopes needed for event read access; do not request write access unless a later feature explicitly needs it.
- Keep calendar tokens server-side, encrypted at rest, and scoped to the signed-in user. Do not log tokens or full event bodies.
- Store the event identifier, provider, time zone, event revision/updated timestamp, and only the meeting fields needed by the app. Let users disconnect and delete imported calendar data.
- Reconcile changed/cancelled events before reminders. Use server-side scheduled reminders for reliable delivery when a user is offline; browser notifications and foreground opening are best-effort client enhancements. Do not claim guaranteed pop-up behaviour where OS/browser restrictions apply.
- Deduplicate reminders by event ID, event revision, reminder offset, and user ID; handle time-zone and daylight-saving changes.

### Release gates

1. Unit tests for calendar parsing, time-zone handling, reminder deduplication, changed/cancelled events, chunk ordering, duplicate chunk retries, checksums, interrupted upload recovery, and local-storage exhaustion.
2. Browser tests for explicit-only microphone activation, folder permission revocation, IndexedDB fallback, refresh/reopen recovery, and notification denial.
3. Integration tests with a test Microsoft tenant/app registration before enabling Outlook OAuth. No real user calendar should be accessed during CI.
4. Verify R2 quota guardrails before every upload-session creation and chunk write; avoid excessive D1 writes by batching chunk acknowledgements/manifests.
5. Keep PR #9 and the deployed staging baseline unchanged. No production deployment, secret changes, PR merge, or storage-backend switch without explicit approval.


### Confirmed meeting-editing and microphone preferences

- All meeting metadata fields remain editable for the entire period the meeting workspace is open, including after the meeting starts and after calendar import. The user may change the meeting title, participants, department, agenda, venue, date/time, and other editable fields at any point. Changes must be visibly saved locally and synchronised to the server when online; show unsaved/syncing/saved status and resolve conflicts rather than silently overwriting.
- Calendar data is an initial prefill only. Later calendar refreshes must not overwrite user edits without an explicit review/confirmation step. Preserve both imported values and user-edited values where useful for auditability.
- Microphone access is a prominent, first-class recorder permission/setup option. Explain why it is needed and provide a clear “Allow microphone” action. A browser may remember the user's grant, but the app cannot silently grant or force a permission. Request access only after an explicit user gesture (the user presses Allow microphone or Start recording); never on page load, calendar sync, reminder, or automatic app opening. If already granted, do not repeatedly prompt. Recording still begins only when the user presses the separate “START RECORDING” button.
- Provide a responsive, polished, modern AI-product interface across desktop and mobile: clear hierarchy, accessible contrast, large touch targets, responsive meeting-detail layout, persistent recording controls, visible local/online save status, and an uncluttered ready-to-record screen. Avoid decorative AI claims; any AI assistance must be labelled and grounded in actual available data.
- The meeting title and all other meeting details remain editable while the meeting workspace is open, including during an active recording. Editing metadata must not stop, restart, or interrupt audio capture.


### Manual calendar synchronisation

- Provide a clearly visible **Sync calendar** action on the calendar/meeting dashboard, in addition to any optional automatic refresh.
- Manual sync is always user-initiated and available on demand. Show the connected provider, last successful sync time, sync-in-progress state, number of events found/imported/updated/cancelled, and any errors.
- Let the user choose a date range (default: upcoming 30 days) and optionally select which calendars to sync. Do not import every calendar by default without the user's selection.
- Manual sync must be incremental where the provider supports it, using provider change tokens/delta queries; handle pagination, event updates, deletions/cancellations, time-zone changes, recurring events and duplicate events.
- Never overwrite user-edited meeting fields silently. Present changed calendar values as a reviewable update, with field-level choices to accept or keep the existing value. Preserve user edits when the source event changes.
- A manual sync must not start, stop, pause or otherwise interfere with an active recording. It may update the event's imported snapshot and show proposed changes for later review.
- If offline, explain that sync is pending and retain the user's local edits. Retry only under user control or an explicitly enabled automatic-sync preference.
- Include a separate **Disconnect calendar** action and explain what calendar data will be retained or deleted.

## Calendar workspace implementation status (development branch)

- The authenticated portal now has a responsive calendar workspace with Month, Week, 15-day, Day and Half-day selection, date navigation, meeting counts, account/source labels, editable meeting details and a separate Accounts & sync view.
- Portable calendar import accepts .ics files exported from Outlook, Microsoft 365, Google Calendar, Apple Calendar and compatible providers. Imported events are currently retained in browser local storage; this is a local import path, not a server-side provider synchronisation service. Clearing imported data leaves manually created events intact.
- The UI keeps Work and Personal Outlook account slots separate. Their Connect controls remain disabled until the Microsoft Entra application registration, redirect URI, delegated consent and encrypted token storage are configured. No Outlook account is represented as connected in this branch.
- The calendar simulation button creates three clearly labelled synthetic events across two source calendars, including an overlap and an event revision update. It does not contact a real provider or create server-side meeting records.
- Manual .ics import currently updates matching UID/source events only when they have not been edited in the app. Edited events are preserved. A later provider-backed sync must add durable server-side event identities, cancellation/deletion reconciliation, recurrence expansion, timezone-safe parsing, pagination/delta tokens and a field-level review queue before being treated as production sync.
- This interface change does not alter the deployed Worker, D1 database, secrets, Google Drive workflow, PR #9 or production storage settings. It is an unmerged development-branch change only.

### Portal gap-fix update (1 Dec 2026)

- Restored the existing guest upload-link creation, external meeting reference, export-all and sign-out controls inside a dedicated Files & continuity area; these existing API workflows must remain available as the calendar UI evolves.
- Added welcome shortcuts for Create meeting, Import calendar and Continue previous meeting.
- Added a first local recorder prototype. Microphone access is requested only from the explicit START RECORDING action. MediaRecorder output is written in short chunks to IndexedDB, with optional File System Access folder saving and a downloadable recording after stop.
- This is not yet the complete approved local-first recorder: IndexedDB recovery after browser restart, persistent recording catalogue, quota preflight/low-storage handling, metadata editing during recording, resumable R2 chunk upload, server verification, and browser-level interruption tests remain outstanding. The UI explicitly reports that online R2 copy is not connected; no online copy is claimed.
- Calendar import remains browser-local .ics only. Real Microsoft/Google OAuth, account selection, server-side encrypted tokens, incremental provider sync, recurrence/time-zone/cancellation reconciliation and field-level conflict review remain outstanding.
- The staging URL still serves the deployed baseline. These changes are on the unmerged feature/local-first-recorder-calendar branch and must not be described as live until separately approved and deployed.


### Meeting workspace settings and dashboard expansion (1 Dec 2026)

- Added a visible Record meeting action that opens the Recorder workspace and creates/selects a meeting before recording. Starting directly from the Recorder also creates a meeting if none is selected.
- Added meeting type and Official/Personal classification fields to meeting creation/editing. The type selector includes general, business, education, project, HR, research and operations choices; the Legal category remains hidden as previously requested.
- Added a Settings tab for the preferred calling name, multiple calendar email labels, Official/Personal classification, and preferred output-location selection. Adding an email only records a local classification; it does not authenticate that mailbox or establish provider sync. OAuth connect buttons remain disabled until provider applications and secure server-side token storage are implemented.
- Added dashboard totals for locally listed meetings, upcoming calendar events, locally recorded/processed entries and server-managed meeting records. Server-managed counts are loaded from the existing authenticated meetings API. These are not yet a full analytics/reporting dashboard and do not infer processing completion from a queued job.
- Meeting list entries show type, Official/Personal tag, current status and local recording download action when a local recording is available.
- Output preference choices are UI preferences only. The recorder currently saves chunks in IndexedDB and can optionally write to a user-selected folder; it does not upload its chunks to R2 or a personal cloud drive. Online R2/Drive output links must not be shown as available until their respective upload and verification flows are implemented.
- Additional login identities, provider account OAuth, real cross-device sync, server-side calendar sync, and a full processed-output analytics dashboard remain pending. No production deployment or merge is included.


### Calendar-source accounts (clarification, 2 Dec 2026)

- Meeting MoM has one application sign-in. Additional email addresses/accounts are calendar sources only; they do not create or link Meeting MoM login identities.
- Calendar-source connections are intended to support Microsoft 365/Outlook, Google Calendar, personal calendars, and company/custom-domain calendars through supported provider authorisation or CalDAV where available. Each source retains its own provider identity and Work/Personal classification.
- Calendar access is read-only by default and is used to show personal commitments, professional meetings, overlapping events and availability in one combined view. Calendar credentials are not application-login credentials.
- .ics import remains a portable fallback. OAuth/CalDAV provider connections require provider-specific app registration, redirect configuration, consent and encrypted server-side token/credential storage before their Connect controls can be enabled.


### Calendar provider OAuth foundation (2 Dec 2026)

- The primary user journey is provider authorisation from a calendar email address; users do not create additional Meeting MoM logins and must never enter their email password into Meeting MoM.
- Google Calendar and Microsoft 365/Outlook OAuth authorisation routes are implemented on the isolated PR branch. OAuth uses state validation, short-lived D1 state records, PKCE, provider-side account identification, read-only scopes, and AES-GCM encryption for access/refresh tokens before D1 persistence.
- Apply `0009_calendar_provider_connections.sql` after migration 0008 before testing the connection routes.
- Configure portal Worker variables `GOOGLE_CALENDAR_CLIENT_ID` and `MICROSOFT_CALENDAR_CLIENT_ID`; configure Worker secrets `GOOGLE_CALENDAR_CLIENT_SECRET`, `MICROSOFT_CALENDAR_CLIENT_SECRET`, and `CALENDAR_TOKEN_ENCRYPTION_KEY`. The encryption key must be 32 random bytes encoded as base64url. Generate one with `openssl rand -base64 32` and convert to base64url (replace + with -, / with _, remove trailing =); store it only as a Worker secret and retain a secure backup because losing it makes stored tokens undecryptable.
- Register the exact callback URL `https://<portal-host>/api/calendar-connections/callback` in both provider applications. Google requires the Calendar API enabled and OAuth consent configured. Microsoft requires delegated `User.Read`, `Calendars.Read`, and `offline_access` consent.
- The callback stores provider tokens encrypted and returns to the portal. The connection list and disconnect endpoints are owner-scoped. No credentials or tokens are exposed to browser storage.
- This commit is the OAuth connection foundation only. Provider event listing, calendar selection, initial/incremental event sync, refresh-token rotation, push notifications, reconciliation, recurrence/time-zone/cancellation handling, CalDAV, and event-to-meeting matching are not yet implemented. Do not describe calendars as continuously synchronised until those gates pass.
- Provider credentials are not configured by this code change; no real calendar was accessed. On 2 Dec 2026, migrations 0008 and 0009 were applied additively to the existing shared control D1 database, and the PR portal Worker was deployed to `meeting-mom-v2-staging`. The separate guest-upload Worker was not redeployed. The processor `status.py` change remains in this PR branch and will take effect in GitHub Actions only after merge to `main`.


### Staging deployment record (2 Dec 2026)

- Portal Worker: `meeting-mom-v2-staging`; deployed PR head `6959375124b1abf8f10599e8b2d62e13f32056ac` as Worker version `84746278-2372-4c96-91b8-7cf0042fe870`.
- Existing shared D1 database: migrations 0008 and 0009 applied successfully. The schema additions are additive; no existing rows were updated.
- Existing portal bindings and `CF_ACCOUNT_API_TOKEN` secret binding were preserved.
- Google/Microsoft OAuth cannot complete until provider client IDs, client secrets and `CALENDAR_TOKEN_ENCRYPTION_KEY` are configured on the portal Worker. No credentials were supplied or changed.
- The PR remains open. Processor workflow stage-history changes are not active in GitHub Actions until the PR is merged to `main`; no production deployment or merge was performed.
