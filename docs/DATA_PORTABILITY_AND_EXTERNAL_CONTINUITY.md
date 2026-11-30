# Meeting MoM V2 — User data portability and external continuity

Status: approved implementation specification for the feature branch. The migration in `cloudflare/migrations/0002_data_portability.sql` is prepared but must not be applied until the user/tenant authentication migration and migration-order review are complete. No portability UI or live transfer integration is claimed as deployed.

## User experience

Each user's meeting record must provide:

1. **Export meeting** — export every available artifact for one meeting.
2. **Export all my data** — export all meeting records and every available artifact owned by the user.
3. **Download manifest** — download a machine-readable JSON manifest containing meeting metadata, artifact names, MIME types, sizes, checksums where available, and download links/identifiers.
4. **Import archive** — allow a user to upload a previously exported Meeting MoM archive and restore its metadata and files into their own account, subject to quotas.
5. **Link external record** — register a file/folder URL and provider/file identifier from a user's own storage. Keep the external reference and a compact continuity snapshot; do not copy the old audio, transcript or complete MoM into R2.
6. **Use as follow-up context** — select an earlier managed or linked meeting. Display whether its external link is reachable; use only explicitly supplied/imported structured action history for follow-up comparison.

## What belongs in the portability package

For every managed meeting, include all existing objects/artifacts that are available:
- Original uploaded audio.
- Meeting metadata and processing status/checkpoint/manifests.
- Original transcript (complete and batch-level, if retained).
- English translation and bilingual transcript.
- AI Evidence and AI Understanding JSON.
- Executive summary and complete conversation summary.
- Final MoM DOCX and any other generated documents.
- Batch evidence/status files and other generated outputs.

Do not silently omit an artifact. The manifest must list every included artifact and any missing/unavailable artifact with a reason.

## Export architecture

- Build a user-scoped artifact inventory from the meeting record and its storage prefix.
- Issue short-lived, authenticated download routes or short-lived download URLs; never make the R2 bucket public.
- Provide a manifest JSON plus per-artifact download links. The UI's "Download all" action should download the manifest and each artifact sequentially, with progress and retry. Do not assume a ZIP is feasible in a Worker memory/runtime.
- A future ZIP option may be added only after testing large recordings, streaming and memory limits. Do not buffer entire recordings in Worker memory.
- Enforce owner_user_id on every export lookup and download. A user must never enumerate or download another user's object by guessing an object key.
- Export/download traffic must be monitored against free-tier limits. If usage is unknown or quota is reached, stop and show the free-limit message.

## Import architecture

- Accept a manifest and files from a user's exported package.
- Validate schema/version, file count, MIME type, per-file size, total size, checksums (when present), safe names and ownership.
- Import into a new meeting ID under the importing user's own R2 prefix; never trust an archive's original object keys or user IDs.
- Enforce current R2 storage and operation ceilings before and during import. On any quota threshold, stop safely and report partial-import state; do not continue to paid usage.
- Preserve the original meeting ID as an external/source identifier in metadata, not as a storage path.

## External drive links and direct transfer

- The no-OAuth/no-external-provider baseline supports **link-only references**: the user pastes a provider share URL and optional file ID/name. Store the URL, provider label, metadata and a compact continuity snapshot in D1. Do not copy the external file into R2.
- A URL alone does not grant the Worker permission to read a private external file. Never scrape private drive pages or assume a share link is publicly accessible.
- Direct server-to-server transfer requires provider-specific authorization (for example, a user-approved Google Drive, OneDrive or Dropbox OAuth/API connection). That is a separate optional integration and must be reviewed for provider permissions, token storage, free quotas and revocation. Do not create Google OAuth credentials as part of this work.
- For the free-only first release, support user download-and-upload plus link-only references. A direct transfer connector may be added later only after the user selects a provider and approves its authorization model.
- If a user shares a public URL, the application may retain it as a reference but must not fetch/import the contents without an explicit import action and a safe, bounded fetch design.

## Follow-up continuity without retaining old files

- When a user links/imports an old meeting, allow them to provide or import a compact structured continuity snapshot: action ID, action text, owner, due date, prior status, evidence note, source meeting title/date, and source artifact reference.
- Keep the snapshot small (maximum 64 KiB per meeting reference) and tenant-scoped in D1.
- Do not copy the old audio, full transcript or complete MoM document into R2 merely to support follow-up.
- The follow-up meeting stores the reference ID and source file URL/ID. It must not fetch the old full file by default.
- Compare new discussion against prior actions using the compact snapshot. Classify completed/in-progress/overdue/deferred/not verified; a mention alone must not mark an action complete. Keep evidence/explicit confirmation.
- If the user wants richer context later, they can explicitly import the prior MoM/summary or re-authorize the provider. The UI must explain that a link-only reference cannot provide the contents of a private file to the processor.

## Storage and privacy

- R2 contains only files the user chooses to keep in managed Meeting MoM storage.
- External references store links and compact structured continuity data only.
- All records and R2 prefixes are tenant-scoped.
- Users can revoke an external link reference and delete managed copies. Explain that deleting a link does not delete the source file from the user's external drive.
- Data export must not expose session tokens, access tokens, API secrets or other credentials.
- The user's export must include a manifest and a data dictionary/version so it remains portable if the service changes.

## Release gates

1. User A cannot list/export/download User B's meetings or artifacts.
2. A complete meeting export inventory includes audio, metadata, transcript, translation, evidence, summaries, MoM and all retained outputs.
3. Large audio downloads stream without buffering whole files in Worker memory.
4. Manifest identifies all included, missing and unavailable artifacts.
5. Import validates and re-keys all objects under the importing user's tenant prefix.
6. Quota exhaustion during import/export stops safely and reports partial state.
7. Link-only reference works without copying the external file into R2.
8. Follow-up can select linked prior records and compare compact action snapshots without downloading the prior full file.
9. Private external URLs are never treated as authorization; no background scraping.
10. Existing Google Drive production path and processor regression tests remain unchanged until full R2 validation.
