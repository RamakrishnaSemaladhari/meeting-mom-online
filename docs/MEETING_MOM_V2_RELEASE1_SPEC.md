# Meeting MoM V2 — Release 1 product and engineering specification

Status: approved development scope, isolated branch only
Branch: feature/local-first-recorder-calendar
Pull request: #11
Date: 2026-12-01

This document converts the product owner's latest decisions into implementation requirements. It does not authorise merge, production deployment, production D1 migration, secrets changes, or a change to the production Google Drive default.

## 1. Release priorities

### Must ship in Release 1
1. Meeting creation requires exactly two fields: meeting date and meeting type. All other meeting metadata is optional.
2. Meeting type is selected before the recorder can start. The recorder must not silently create a default meeting type.
3. Explicit user-initiated microphone permission and recording start; never auto-start.
4. Local-first recording with recovery-safe chunk persistence. Network loss must not stop capture.
5. User-configurable upload policy: Wi-Fi only, Wi-Fi and mobile data, or manual upload. Local recording continues independently of connectivity.
6. Resumable chunk upload to private R2 with stable meeting/session IDs, chunk sequence numbers, checksums, idempotent retries, upload acknowledgements and final completeness verification.
7. Whisper transcription for multilingual meetings, including mixed-language meetings where the selected Whisper model/runtime supports the languages. Preserve original-language transcript. Offer a separately generated translation into a user-selected output language. Do not translate by overwriting the source transcript.
8. Progressive processing of uploaded chunks, followed by ordered transcript reconciliation and a final whole-meeting AI report.
9. Editable report workspace with report type selected by meeting type: professional Minutes of Meeting, concise notes, or structured summary. Include agenda/topics, decisions, deliverables, action items, owners, due dates, risks/dependencies, next-meeting proposal and source references/timestamps.
10. Explicit confidence/confirmation state for extracted owners, dates, commitments and prior-action completion. Never invent an assignee, deadline, decision or completion status.
11. Previous-meeting continuity: link one or more earlier Meeting MoM records; compare action items and show completed, pending, overdue or unverified status only when evidence supports it. Let the user confirm/update statuses.
12. Editable report and transcript, with DOCX and PDF export. Export must use the final edited content and include meeting metadata and configured branding fields where present.
13. Calendar conflict detection across imported/connected calendars. Detect overlap, buffer-time conflicts and same-day scheduling pressure; show conflicts before confirming a meeting.
14. Meeting preparation briefing: upcoming meeting purpose, agenda, attendees/organiser, prior meeting context, outstanding actions, relevant linked files, calendar conflicts and suggested questions. Clearly distinguish imported facts from AI suggestions.
15. Main dashboard: total meetings, upcoming, recorded, processing, completed reports, failed/interrupted processing; filter by date, Official/Personal, meeting type and calendar account. Department/project/participant analytics are later-version scope.
16. Responsive desktop and handheld layouts, with touch-friendly recorder controls and consistent meeting/report access.
17. Preserve Google Drive production processing as default/fallback. R2 is enabled only for explicitly selected/tested development flow until release gates pass.

### Later version — do not expand Release 1 with these
- Voice sample enrollment and biometric speaker identification.
- Named speaker profiles, team/person grouping (Sales, Project A, Project B, etc.) and speaker-wise summaries.
- Automatic action-item deadline reminders and follow-up campaigns.
- Department/project/participant analytics.
- Custom library of 3–4 selectable MoM templates per meeting subtype.
- One-time full corporate branding pack (logo, company identity, static footer/header and other brand assets). Release 1 may collect basic personal/company profile fields but must not imply full template/branding automation is complete.

## 2. Meeting creation and recorder gate

- Date and meeting type are the only required fields.
- Meeting title, time, venue/link, attendees, organiser, department, project, agenda, previous meeting reference and notes are optional.
- Meeting type selection must occur before START RECORDING is enabled.
- User may choose the report output mode: MoM, Notes Summary or Meeting Summary. A recommended default may be proposed from meeting type, but the user can change it.
- All metadata remains editable while recording and after recording. Editing metadata must not interrupt capture.
- A meeting's Official/Personal classification is explicit and editable; account classification may prefill it but must not lock it.

## 3. Offline and online recording

### Local capture
- Request microphone only after an explicit user gesture.
- Persist audio chunks locally as they are produced; do not hold the entire meeting only in RAM.
- Request persistent browser storage where supported; run storage/quota preflight and warn early.
- Use IndexedDB as the durable browser fallback. Use the File System Access API for a user-selected folder where supported and permitted.
- A local save failure must be clearly surfaced; never show a false "saved" state.
- Recover an interrupted session after refresh/reopen where the browser still retains the local data. Do not promise recovery after browser storage is cleared or device loss.

### Upload policy
- User setting: Wi-Fi only / Wi-Fi and mobile data / manual upload.
- Browser network-type signals are not uniformly available. When connection type cannot be reliably determined, ask the user or treat it as metered according to the selected safe policy; never silently consume mobile data under Wi-Fi-only mode.
- Recommended initial upload segment: up to 10 minutes, with sequence-numbered subchunks persisted continuously. This is a processing batch boundary, not a requirement to keep 10 minutes of audio in memory.
- Retry with exponential backoff, resumable acknowledgements and idempotent chunk keys. Pause on quota or authentication errors and explain the cause.
- The original local copy remains available after upload and processing.
- Display separate states: Recording, Local copy saved, Waiting for connection, Uploading batch N, Upload interrupted, Online copy verified, Processing, Report ready, Processing failed.
- Verify every expected chunk and the assembled audio object before declaring the online copy complete.

### Progressive processing
- A processing job may begin when a complete upload batch is acknowledged.
- Whisper transcription results are stored with batch sequence and time offsets.
- The finalizer orders batches, reconciles overlap/context around boundaries, deduplicates repeated words where possible, and creates the authoritative complete transcript.
- AI summaries may be provisional during upload. Mark them provisional until all expected audio is present and final reconciliation completes.
- A failed batch must be retryable without re-uploading already verified batches.

## 4. Multilingual transcription and translation

- Provide Auto Detect and explicit spoken-language selection. Include English, Telugu and Hindi as first-class choices; expose other languages supported by the configured Whisper model.
- For mixed-language meetings, use Whisper's supported multilingual/auto-detection mode where the configured model/runtime supports it. Do not promise language detection beyond tested model capability.
- Preserve source-language transcript and timestamps.
- Translation is a separate artefact with selected target language, generated from the reconciled source transcript.
- Let the user regenerate translation without rerunning audio transcription.
- Keep language labels and any uncertain/low-confidence spans visible for correction.
- Test code-switching between Telugu, Hindi and English, names, numbers, dates and business terminology.

## 5. AI report structure

The report editor must support:
- Meeting title, date/time, type, classification, venue/link, organiser and attendees (only where supplied).
- Meeting objective and agenda.
- Executive summary.
- Discussion points grouped by agenda/topic, with transcript time references.
- Decisions and approvals.
- Deliverables and commitments.
- Action register: action, owner, due date, priority, dependency, status, evidence/source timestamp.
- Risks, blockers and unresolved questions.
- Previous-meeting action review: completed / pending / overdue / unverified, with evidence or user confirmation.
- Proposed next meeting date/time, agenda and preparation items. This is a suggestion, not an automatically booked event.
- Editable content, save state, version history or recoverable draft, and DOCX/PDF export.
- Email/share action must be a user-reviewed draft with recipient selection and explicit send confirmation. Do not auto-email participants.

## 6. Calendar conflicts and preparation

- Conflict detection uses the user's imported/connected calendars and the meeting's actual time zone.
- Detect direct overlaps and configurable travel/preparation buffers.
- Explain which calendar event causes a conflict and provide a link/reference when available.
- Do not auto-reschedule or modify provider events.
- Preparation briefing is generated before a meeting and refreshed when the user requests it or accepts a calendar update.
- Include linked prior meeting reports and action status, relevant documents the user has explicitly linked, agenda and attendee details, unresolved decisions, conflicts and suggested questions.
- Distinguish facts, prior-meeting evidence and AI suggestions.

## 7. Dashboard and data portability

- Main dashboard totals: All meetings, Upcoming, Recorded, Processing, Reports ready, Processing failed/interrupted.
- Filters: date range, Official/Personal, meeting type, calendar account/provider, project/department where supplied.
- Each meeting card should link to its recording, transcript, translation, editable report, DOCX, PDF and linked prior meeting where those artefacts exist. Never show a link as available until verified.
- Provide export-all manifest and individual downloads; a ZIP export may be added only after size limits and streaming behaviour are tested.
- Cross-device access requires server-synced meeting metadata and verified cloud artefacts. Local-only recordings remain device-specific until uploaded.

## 8. Security, privacy and operating boundaries

- Calendar OAuth tokens and provider credentials must remain server-side, encrypted at rest; never localStorage or logs.
- Least-privilege read-only calendar scopes.
- Recording and transcription consent notice must be visible and recording must be user initiated.
- Tenant/user ownership enforced on every meeting, chunk, artefact and export.
- Signed, short-lived upload authorization; validate content type, size, sequence, checksums, quota and ownership.
- Keep R2 private; no public bucket URLs.
- Do not expose meeting transcript or recording through unauthenticated guest links.
- Retain the production Google Drive route unchanged until the new R2 pipeline passes acceptance tests and the owner explicitly approves activation.

## 9. Release acceptance gates

1. Mandatory date/type gate tested on desktop and mobile.
2. Offline recording for at least 60 minutes with local chunk persistence; network interruption does not stop recording.
3. Browser refresh/reopen recovery test, including denied/revoked folder permission and IndexedDB fallback.
4. Wi-Fi-only policy verified not to upload over a connection identified as metered; unknown network type follows the safe fallback.
5. Chunk ordering, duplicate retry, missing chunk, checksum mismatch, interrupted upload, final assembly and quota exhaustion tests.
6. Whisper tests for English, Telugu, Hindi and mixed/code-switched speech; translation tests keep original transcript unchanged.
7. Progressive batch transcript is provisional; final transcript/report is produced only after completeness verification.
8. DOCX and PDF exports reopen correctly and match the final edited report.
9. Action extraction does not fabricate owners/deadlines/status; previous-meeting status requires evidence or user confirmation.
10. Calendar overlap, buffer, time-zone, daylight-saving and changed/cancelled event tests.
11. Preparation briefing links to correct prior meeting records and identifies suggestions separately.
12. Tenant isolation and artifact authorization tests.
13. Browser-based responsive tests on desktop and handheld viewport sizes.
14. Existing Google Drive processing regression suite remains green.
15. No merge or production deployment until the product owner explicitly approves the release candidate.

## 10. Open implementation dependencies (not user rework)

- Inspect and extend the existing Whisper/Ollama processor pipeline and artifact index rather than building a parallel processor.
- Verify actual Whisper model/runtime capabilities before exposing multilingual modes.
- Add the minimum D1 schema needed for upload sessions, chunk ledger, language/report preferences, report drafts/versions, calendar conflicts and meeting links. Migrations must be additive and isolated.
- Implement private R2 chunk session endpoints with quota reservations and final object verification.
- Add calendar provider OAuth only after provider app registration and redirect configuration; .ics remains the fallback.
- Add tested DOCX/PDF generation in the existing processor environment.
- Browser testing is a required gate; Worker unit tests alone are not sufficient.
