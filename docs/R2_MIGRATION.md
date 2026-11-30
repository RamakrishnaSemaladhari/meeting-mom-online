# Cloudflare R2 migration (shared upload)

## Target architecture
- A private R2 bucket stores audio and all generated artifacts.
- A small Cloudflare Worker issues expiring, single-use upload links. Guests need no Cloudflare account or OAuth.
- D1 stores hashed link tokens and upload-intent metadata only.
- The Worker streams the browser's raw PUT body into R2, verifies object size, writes meeting metadata/status, and sends the existing `meeting-ready` GitHub repository_dispatch event.
- GitHub Actions uses the S3-compatible R2 API through the existing processor storage interface. Whisper, translation, AI evidence, validation, batching and DOCX generation remain unchanged.

## One-time Cloudflare setup
1. Enable R2 for the Cloudflare account (R2 is currently disabled on the connected account).
2. Create private bucket `meeting-mom-private` in APAC if available.
3. Create D1 database `meeting-mom-control` and apply `cloudflare/schema.sql`.
4. Deploy `cloudflare/worker.js` as `meeting-mom-r2-gateway` with:
   - R2 binding `BUCKET` -> `meeting-mom-private`
   - D1 binding `DB` -> `meeting-mom-control`
   - variable `GITHUB_REPOSITORY=RamakrishnaSemaladhari/meeting-mom-online`
   - secrets `ADMIN_TOKEN` (random admin-only secret) and `GITHUB_TOKEN` (fine-grained GitHub token with repository Contents: read/write permission sufficient for repository_dispatch; Actions read is optional)
5. Create an R2 S3 API token restricted to this bucket with Object Read & Write. Add GitHub repository Actions secrets:
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET=meeting-mom-private`
   - GitHub repository variable `STORAGE_BACKEND=r2`
6. Add Worker URL as the Meeting MoM upload gateway in the web application when ready.

## Shared-link security
- Link tokens are 256-bit random values. Only SHA-256 hashes are stored in D1.
- Default expiry is 24 hours; admin can choose 1–168 hours.
- Links allow one completed upload, with an administrator-selected size cap (default 90 MB, maximum 90 MB; this stays below the standard Workers request-body limit).
- The bucket remains private. Audio is uploaded via an authenticated Worker stream; no R2 keys are exposed to guests.
- Do not place meeting content or tokens in public GitHub artifacts/logs.

## Processor compatibility
Set `STORAGE_BACKEND=r2` and the four `R2_*` variables. R2Store mirrors the DriveStore methods used by the current pipeline. Existing Google Drive remains available by setting `STORAGE_BACKEND=google_drive` (the default).

## Current deployment gate
The connected Cloudflare account currently returns error 10042: R2 must first be enabled in the Cloudflare Dashboard. No bucket, D1 database, Worker, or live upload link has been created by this change. The PR is code-only until the account owner enables R2 and supplies the one-time GitHub and Worker secrets.
