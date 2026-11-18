# Hosted backend blueprint

This folder contains an **early Supabase cloud schema and client adapter**, not a live connection. Without `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`, the app continues to use its Windows-only Node service and SQLite database. The cloud sign-in/workspace screen, cloud records adapter, private video uploads, and atomic plan-save function are implemented, but no live project has been configured or used to verify them. Do not use a customer production project or copy valuable videos until the schema is staged, policy checks pass, and the migration path is reviewed.

## What the schema establishes

- Each record belongs to a workspace; membership checks protect tenant rows with PostgreSQL Row Level Security.
- The media bucket is private. Object names begin with the workspace UUID, so storage policies can check membership. Users can register only an object that already exists in the bucket, with an allowed video type and a size within the 2 GiB bucket limit. Overwriting an existing object is disabled, and storage deletion is denied while a video is attached to a post.
- Social account labels are separate from credentials. Encrypted OAuth credentials and publishing jobs live in a non-public schema for a backend worker.
- Posts can have one delivery per social profile. An authenticated scheduling function checks workspace membership, user opt-in, the future publish time, video readiness, and account connection before creating a private job. A worker claims jobs with expiring lease tokens, then records immediate publication, a provider-scheduled upload awaiting confirmation, or a retry/review failure.
- Migration `20261111000800_preserve_scheduled_delivery_state.sql` moves YouTube jobs into the queue immediately so the worker can upload and pass the future publish time to YouTube; successful provider-scheduled uploads remain `Queued` until a separate status check confirms publication.
- Migration `20261111000900_worker_youtube_context.sql` adds service-role-only job context, credential update, lease renewal, account reconnect, and YouTube delivery-status RPCs.
- Migration `20261111001000_youtube_oauth_state.sql` adds ten-minute, single-use OAuth state and PKCE verifier storage; only service-role functions can create or consume it.
- Migration `20261111001100_cloud_youtube_scheduling.sql` enables explicit cloud YouTube opt-in and atomically inserts the publishing jobs with the plan.
- The client saves a post and its destination rows through one membership-checked Postgres function, so partial plan updates do not leave a post with only some destinations saved. Cloud-mode publishing remains disabled until authorization is wired, the worker is deployed, and the live migration set is reviewed.
- Removing a video uses a narrow membership-checked database function to detach eligible destination-free draft posts. The browser is not granted general post-update permission for this operation.
- Generation requests have a provider-neutral record. A provider should be enabled only after its API access, quota, and usage rights are confirmed.

## Required next implementation work

1. Create a disposable Supabase project, apply the migrations in order, configure the email redirect URL and publishable key, then verify sign-in and workspace creation.
2. Run tenant isolation allow/deny checks against real authenticated users before copying any data or using a production project.
3. Finish cloud cleanup, link renewal, backup/export, and local-to-cloud migration with a clear preview and explicit confirmation.
4. Deploy the Node worker and configure a Google Web application OAuth client with its exact callback URL. Keep Supabase secret keys, provider secrets, and token-encryption keys on the server only.
5. Add operational logs, retries, account revocation, and failure recovery before enabling automatic publishing.

## Scheduled worker security decision

Run cloud OAuth callbacks and scheduled delivery in a dedicated server process with a durable background loop. The app accepts videos up to 2 GiB and YouTube uploads stream the selected video to the provider; Supabase Edge Functions have a bounded runtime (currently up to 150 seconds on Free and 400 seconds on paid plans), so they are not the upload worker for this product. The worker keeps the Supabase secret key and provider credentials in its host's secret store, never in the Vite app. It polls the private queue through the restricted service-role RPCs instead of requiring `pg_cron` plus `pg_net` to send a key to an Edge Function. If a future deployment uses Supabase Cron to invoke another service, follow the current Supabase secret-handling guidance and review the temporary request queue exposure first.

The queue claim/complete/fail helpers remain in the non-API `private` schema. Migration `20261111000700_publish_worker_rpc.sql` exposes only narrow `public` RPC wrappers, checks for the `service_role`, and grants execution to that role alone. The worker can call those wrappers without exposing the private schema. Verify role denial and lease behavior against a disposable live project before enabling a worker.

The first worker implementation is in `worker/index.mjs` and can be started with `npm run worker` after the required environment variables are set. It streams cloud videos to YouTube, reconciles remote publishing status, and provides a PKCE OAuth start/callback used by the cloud Accounts screen when `VITE_WORKER_API_URL` is configured. The cloud composer exposes the automatic YouTube opt-in only when that worker URL is configured; the database also rejects non-YouTube or unconnected targets. This has not been exercised against a real Google OAuth client or live Supabase project. Do not enable it for production until the callback and worker have passed staging review.

## Why this is the current candidate

Supabase provides managed Postgres, Auth, private Storage with RLS, and a durable Postgres queue. Those pieces fit the shared website/Android backend. A separate server-side worker is still needed for provider OAuth, publishing, media processing, retries, and scheduled delivery. This is a blueprint; no account has been created and no service has been deployed.

References:

- [Supabase Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security)
- [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)
- [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)
- [Supabase Queues](https://supabase.com/docs/guides/queues)
- [Supabase Scheduling Edge Functions](https://supabase.com/docs/guides/functions/schedule-functions)
- [Supabase Edge Function authentication](https://supabase.com/docs/guides/functions/auth)
- [Supabase Edge Function runtime limits](https://supabase.com/docs/guides/functions/limits)
