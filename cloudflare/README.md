# Meeting MoM Cloudflare gateway

The shared-upload Worker and D1 schema are in this directory. Follow [the R2 migration guide](../docs/R2_MIGRATION.md) for account setup, bindings, secrets, and activation.

## V2 account portal

- The deployment is split: `meeting-mom-v2-staging` is the authenticated portal Worker; `meeting-mom-v2-upload` is the public guest-upload Worker. The portal points share links to the guest Worker. Keep both `workers.dev` hostnames disabled until secrets and Access are configured.
- Set Worker variables `ACCESS_TEAM_DOMAIN` (team domain host, without scheme) and `ACCESS_AUD` (the Access application audience tag).
- On the portal Worker, configure `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and secret `CF_ACCOUNT_API_TOKEN` (account-scoped D1 Read only).
- On the guest Worker, configure secrets `PROCESSOR_TOKEN` and `GITHUB_TOKEN`. Configure matching GitHub Actions secret `MEETING_MOM_PROCESSOR_TOKEN` and repository variable `MEETING_MOM_GATEWAY=https://meeting-mom-v2-upload.kingramakrishna.workers.dev`.
- Set portal Worker variable `GUEST_UPLOAD_BASE_URL` to the same guest Worker URL.
- The portal supports tenant-scoped meeting listings, user-owned guest upload links, external link-only references, manifests and sequential individual artifact downloads.
- Apply D1 migrations in order: base `schema.sql`, then `0002_data_portability.sql`, `0003_auth_sessions.sql`, `0004_artifact_index.sql`, `0005_free_tier_guard.sql`, and `0006_d1_reservations.sql`.
- Completed R2 processor runs index all objects under their meeting prefix. The Worker reserves R2 Class A/B operations and enforces a daily application request ceiling. Processor-side R2 calls reserve against the same monthly counters. The index is tenant-owned through the original meeting record. Existing legacy Drive records are not automatically imported into this D1 index.

## Current implementation boundaries

- External provider URLs are references only; private files are not fetched. Direct Google Drive/OneDrive/Dropbox transfer requires separate provider authorization and is not part of this release.
- Export-all downloads the JSON manifest and each indexed artifact sequentially; it does not create a ZIP archive.
- Import/restore is not yet implemented. Do not describe this portal as a complete backup/restore product until import validation and round-trip tests exist.
- The account-wide D1 monitor requires the `CF_ACCOUNT_API_TOKEN` Worker secret with account-scoped D1 Read permission and the `CF_ACCOUNT_ID` variable. A scheduled monitor refreshes all account D1 database sizes and this bucket's R2 bytes every 6 hours. Missing/stale snapshots fail closed. The app reserves 700,000 Class A and 7,000,000 Class B operations monthly, a 9 GB R2 storage ceiling, a 90,000 daily app request ceiling, 4.5 million estimated D1 row reads/day and 90,000 estimated D1 row writes/day. D1 write estimates are conservatively retained in a reservation ledger rather than silently released. These app limits do not observe other Workers or other account traffic; do not claim they guarantee zero account-wide charges. Confirm Free plan and account-wide usage in the dashboard before activation.
- Google Drive remains the production default. Do not change `STORAGE_BACKEND` or deploy this Worker until the release gates pass.
