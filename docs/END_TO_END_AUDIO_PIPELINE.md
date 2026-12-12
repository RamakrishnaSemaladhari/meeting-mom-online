# End-to-end audio recording and Meeting MoM delivery

## Public portal address

The user-facing public landing page is served by the existing `fivecheckmate` website Worker at **https://5checkmate.com/mom**. It presents three links: Terms & Conditions, IT / Other Requirements, and Open Application. The Open Application link launches the separate authenticated Meeting MoM UI at **https://meeting-mom-v2-staging.kingramakrishna.workers.dev/app**. The public landing page does not require Cloudflare Access; authentication is required only when entering the application. The public landing and information pages are served by the `fivecheckmate` website Worker: `/mom` (three primary links), `/mom/terms`, and `/mom/requirements`. The landing page links to the application at `/app`; it does not redirect the landing-page URL itself.

## Product flow

The signed-in Meeting MoM portal is the user-facing control plane. The guest upload Worker owns the one-use upload session and private R2 write. GitHub Actions is the processing engine. R2 is the durable source for audio, processing status and generated outputs. D1 stores tenant ownership and artifact metadata.

### In-app recording

1. The browser requests microphone permission only after the user presses RECORD.
2. MediaRecorder chunks are persisted locally in IndexedDB while recording. The local copy remains available even if the network fails.
3. After STOP, the browser assembles the local chunks into one audio Blob.
4. The user can select Online mode for automatic upload, or use Upload to Meeting MoM after recording. A failed upload can be retried from the retained local Blob.
5. The portal creates an expiring, one-use share link through its authenticated session. The link is owned by the signed-in user.
6. The browser uses the link token to create an upload intent on the guest Worker, uploads the Blob to private R2, and calls the completion endpoint. The guest Worker allows cross-origin requests only from the configured portal origin (PORTAL_ORIGIN, defaulting to the deployed staging portal origin).

Recordings up to 8 MB use a direct R2 PUT. Larger recordings automatically use 16 MB R2 multipart parts. Each accepted part is recorded in D1 so an interrupted upload can resume without re-sending completed parts. The default per-file cap is 2 GB (configurable through MAX_UPLOAD_BYTES); the free-tier quota guard still decides whether a given upload can proceed.

### Cloudflare-to-GitHub handshake

1. The guest Worker verifies the uploaded R2 object's existence and exact byte size.
2. It writes meeting_metadata.json and an initial PROCESSING_STATUS.json to the meeting prefix.
3. It dispatches GitHub repository_dispatch event meeting-ready-r2 with the meeting ID and exact R2 object keys.
4. The Worker uses a guarded D1 upload-intent state transition (uploaded -> dispatching:<timestamp> -> queued) to prevent duplicate dispatches. If the GitHub response is lost, it reconciles against GitHub Actions runs before retrying.
5. The R2 workflow validates the payload, downloads the exact audio object, processes it and writes progress/status plus outputs to the same meeting prefix in R2.

Do not dispatch the legacy meeting-ready event to the R2 workflow. The Drive workflow remains separate.

### GitHub processing and quality gates

- FFmpeg/ffprobe validates and segments the audio.
- Whisper performs transcription; primary and fallback attempts are quality checked.
- Ollama performs the local AI analysis, synthesis and MoM generation.
- A failed transcript quality gate must never be converted into a completed MoM.
- COMPLETED means the final outputs were generated and persisted.
- PARTIAL means transcript quality failed; only clearly labelled review-only transcript and quality-summary text are published. It is not a completed MoM.
- FAILED means processing could not complete.
- A green GitHub job is not itself proof of a completed MoM. The R2 status document is authoritative for the product status.

### Return path to Cloudflare and browser

The processor writes the final status and output files to R2. The browser polls the portal Worker, which reads the status document. When the user opens a meeting manifest, the portal Worker lists the meeting's R2 objects and idempotently synchronises user-facing artifact metadata into D1. This is intentionally a pull/reconciliation design: GitHub does not need to call the Worker over the public edge, avoiding the previous GitHub-runner-to-Worker HTTP 403/1010 failure mode.

Intermediate BATCHES/ objects and edit-history backups are not exposed as user artifacts. Guest tracking links can download only objects inside their own meeting prefix and outside those internal folders.

### Editable and downloadable outputs

- Generated DOCX, TXT, Markdown, JSON and other published files are downloadable from the signed-in meeting detail panel.
- Plain-text and Markdown artifacts (.txt and .md) have an Edit text action. Saving writes the edited text back to the same R2 object and first preserves the previous version under EDIT_HISTORY/.
- DOCX files are downloadable and editable in Word or another compatible editor; the browser editor does not directly edit DOCX binary files.
- Guest tracking pages expose published output downloads using the original one-use upload token. They do not expose intermediate batch files.

## Configuration contract

### Portal Worker

- APP_MODE=portal
- ACCESS_TEAM_DOMAIN and ACCESS_AUD for Cloudflare Access authentication
- DB bound to the meeting-mom-control D1 database
- BUCKET bound to the private meeting-mom-private R2 bucket
- GUEST_UPLOAD_BASE_URL set to the guest upload Worker origin
- GITHUB_REPOSITORY set to RamakrishnaSemaladhari/meeting-mom-online
- CF_ACCOUNT_API_TOKEN for the scheduled free-tier usage monitor

### Guest upload Worker

- APP_MODE=guest
- Same D1 and R2 bindings
- GITHUB_REPOSITORY and GITHUB_TOKEN as above
- PORTAL_ORIGIN=https://meeting-mom-v2-staging.kingramakrishna.workers.dev (authenticated app origin; the guest upload Worker also permits the public landing origin https://5checkmate.com)
- PROCESSOR_TOKEN remains reserved for authenticated internal processor endpoints; the browser never receives it

### GitHub Actions repository configuration

- R2_ACCOUNT_ID
- R2_ACCESS_KEY_ID
- R2_SECRET_ACCESS_KEY
- R2_BUCKET=meeting-mom-private
- MEETING_MOM_PROCESSOR_TOKEN only for any retained authenticated internal processor routes
- STORAGE_BACKEND=r2 for the R2 workflow

The R2 workflow consumes meeting-ready-r2; the Drive workflow consumes meeting-ready.

## Release acceptance tests

Do not label the product end-to-end passed until all of these are demonstrated against the deployed portal and guest Workers:

1. Signed-in user starts and stops a browser recording; local IndexedDB copy is downloadable.
2. Online mode uploads to R2 with visible progress; manual retry works after a simulated network failure.
3. R2 contains the exact audio bytes and metadata; D1 links the meeting to the correct owner.
4. Exactly one meeting-ready-r2 dispatch is accepted for the meeting, including retry after a lost response.
5. GitHub R2 workflow starts, downloads the exact audio and publishes intermediate progress to R2.
6. A clean English recording passes the transcript quality gate and produces the expected transcript, translation, summary, evidence and DOCX outputs.
7. A mixed English/Telugu/Hindi recording is evaluated without passing a combined language string to Whisper; unsupported/low-quality windows remain PARTIAL.
8. The portal shows live status, lists all published artifacts, downloads them, edits a TXT/MD artifact, and preserves an edit-history backup.
9. A guest tracking link downloads only published outputs belonging to that meeting.
10. A failed run is shown as FAILED, not as a completed MoM.

## Known limits until further work

- Browser and guest-link recording uploads use resumable multipart R2 transfer for files above 8 MB, with a default 2 GB per-file cap. D1 migration 0007_resumable_r2_uploads.sql must be applied before deploying this version.
- Mixed-language transcription quality still requires real-recording acceptance. The quality threshold must not be lowered to force a DOCX.
- A deployed Worker configuration/source read-back does not replace a live audio upload and end-to-end processing test.
