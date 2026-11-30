# Meeting MoM Cloudflare gateway

The shared-upload Worker and D1 schema are in this directory. Follow [the R2 migration guide](../docs/R2_MIGRATION.md) for account setup, bindings, secrets, and activation.

## V2 account portal

- Open `/app` on the Worker hostname. Protect the hostname with a Cloudflare Access application and an allow policy before enabling user sign-in.
- Set Worker variables `ACCESS_TEAM_DOMAIN` (team domain host, without scheme) and `ACCESS_AUD` (the Access application audience tag).
- Configure the Worker secret `PROCESSOR_TOKEN`; configure the matching GitHub Actions secret `MEETING_MOM_PROCESSOR_TOKEN` and repository variable `MEETING_MOM_GATEWAY` (Worker base URL).
- The portal supports tenant-scoped meeting listings, user-owned guest upload links, external link-only references, manifests and sequential individual artifact downloads.
- Apply D1 migrations in order: base `schema.sql`, then `0002_data_portability.sql`, `0003_auth_sessions.sql`, and `0004_artifact_index.sql`.
- Completed R2 processor runs index all objects under their meeting prefix. The index is tenant-owned through the original meeting record. Existing legacy Drive records are not automatically imported into this D1 index.

## Current implementation boundaries

- External provider URLs are references only; private files are not fetched. Direct Google Drive/OneDrive/Dropbox transfer requires separate provider authorization and is not part of this release.
- Export-all downloads the JSON manifest and each indexed artifact sequentially; it does not create a ZIP archive.
- Import/restore is not yet implemented. Do not describe this portal as a complete backup/restore product until import validation and round-trip tests exist.
- The application limits are not a guarantee against account-wide Cloudflare billing. Keep the Worker and R2 on Free, monitor account-wide usage, and do not activate production R2 until quota guards and billing controls are verified.
- Google Drive remains the production default. Do not change `STORAGE_BACKEND` or deploy this Worker until the release gates pass.
