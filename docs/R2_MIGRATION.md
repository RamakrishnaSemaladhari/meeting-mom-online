# Cloudflare R2 migration and current architecture

The active R2 design is documented in [END_TO_END_AUDIO_PIPELINE.md](END_TO_END_AUDIO_PIPELINE.md). This file records the storage and deployment contract.

## Architecture

- The signed-in portal Worker manages users and meeting records.
- The guest upload Worker issues one-use upload sessions and streams browser uploads to private R2.
- D1 stores hashed share tokens, upload-intent state, tenant ownership and artifact metadata.
- GitHub Actions receives repository_dispatch event meeting-ready-r2 and reads/writes R2 through the S3-compatible API.
- The processor writes PROCESSING_STATUS.json and generated outputs to the meeting's R2 prefix.
- The portal reads the R2 status and synchronises artifact metadata when a signed-in user opens the meeting manifest. GitHub does not need to call the public Worker index endpoint.

The legacy Google Drive workflow remains separate and continues to consume meeting-ready.

## Current Cloudflare resources

- Portal Worker: meeting-mom-v2-staging
- Guest upload Worker: meeting-mom-v2-upload
- Private R2 bucket: meeting-mom-private
- D1 database: meeting-mom-control

Both Workers are deployed with workers.dev enabled and share the D1/R2 resources. GitHub source changes still require a deployment step; PR #19 has now been deployed to both Workers.

## Required configuration

### Guest upload Worker

- APP_MODE=guest
- DB bound to meeting-mom-control
- BUCKET bound to meeting-mom-private
- GITHUB_REPOSITORY=RamakrishnaSemaladhari/meeting-mom-online
- GITHUB_TOKEN with repository dispatch permission and Actions read permission for lost-response reconciliation
- PROCESSOR_TOKEN for authenticated internal processor routes
- PORTAL_ORIGIN=https://meeting-mom-v2-staging.kingramakrishna.workers.dev
- MAX_UPLOAD_BYTES=2147483648 (2 GiB default; subject to free-tier usage gate)

### Portal Worker

- APP_MODE=portal
- DB bound to meeting-mom-control
- BUCKET bound to meeting-mom-private
- GUEST_UPLOAD_BASE_URL set to the guest Worker origin
- Cloudflare account-usage API token with read-only D1/database usage permissions, stored as CF_ACCOUNT_API_TOKEN, for the free-tier usage monitor

### GitHub Actions

- R2_ACCOUNT_ID
- R2_ACCESS_KEY_ID
- R2_SECRET_ACCESS_KEY
- R2_BUCKET=meeting-mom-private
- MEETING_MOM_PROCESSOR_TOKEN only if a retained authenticated internal processor endpoint is used

## Free-tier guardrail

The Worker deliberately fails closed when D1/R2 usage snapshots are missing, unhealthy or older than six hours. The portal Worker refreshes those snapshots on its configured schedule. If CF_ACCOUNT_API_TOKEN is absent or lacks the required read permission, the monitor marks the D1 snapshot unhealthy and new uploads/processing are paused. Do not remove this guardrail merely to make uploads appear to work; configure the scoped read-only token instead.

## Upload limits and privacy

- Share tokens are random, single-use, time-limited values. D1 stores only the token hash.
- Files up to 8 MiB use a direct PUT; larger files use 16 MiB resumable R2 multipart segments.
- Default per-file limit is 2 GiB, configured by MAX_UPLOAD_BYTES.
- D1 migration 0007_resumable_r2_uploads.sql adds the persisted multipart upload ID and completed-part manifest; it has been applied to the live meeting-mom-control database.
- R2 remains private; the browser never receives R2 S3 credentials.
- The local IndexedDB recording remains available if the upload fails.
- Intermediate batch files and edit-history backups are not exposed as published user artifacts.

## Release status

PR #19 is merged and both Workers are deployed at 100% traffic. The D1 multipart migration and Worker bindings have been verified by read-back. This does not prove a live audio upload, GitHub processing run, or artifact download. The end-to-end release acceptance tests in END_TO_END_AUDIO_PIPELINE.md must pass before the application is declared production-ready.
