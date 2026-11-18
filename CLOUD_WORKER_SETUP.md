# GRL Creations scheduled worker (early implementation)

The project contains a Node worker and a Cloudflare module-worker entry point in `worker/cloudflare.mjs`, with deployment settings in `worker/wrangler.toml`. This production worker uses Supabase for its durable queue and private media storage. The Meta additions still require the new migration, Meta app configuration, and deployment before account connections can work.

## What it does

- Claims due jobs through service-role-only Supabase RPCs.
- Streams a private cloud video to YouTube's resumable upload endpoint and passes the scheduled publish time to YouTube.
- Renews the job lease during long transfers so another worker does not normally claim the same upload.
- Encrypts refreshed Google credentials with AES-256-GCM and writes them through a server-only RPC.
- Checks queued YouTube uploads and records when YouTube reports public or rejected status.
- Publishes Facebook Page Reels, Instagram Reels, and Threads video posts at their scheduled time after Meta setup is complete.

TikTok publishing is not connected. Do not mark a cloud account connected manually or create production jobs to test this code.

## Target host

Cloudflare Workers Free is the target for the personal pilot. Use a Cron Trigger to check the durable Supabase queue and start YouTube uploads from the cloud. YouTube accepts the video and its future `publishAt` time before the laptop can be shut down; the Worker and YouTube complete the scheduled workflow online. The worker must stream the private cloud video, record provider acceptance, and avoid duplicate retries if a result is uncertain. Cloudflare's free Cron CPU and runtime limits make this a best-effort pilot, so test private uploads before relying on it.

## Deploy the Cloudflare Worker

This step requires the Supabase migration, Google OAuth Web application credentials, and Meta developer app values first. From the project folder, run `npm run worker:deploy:cloudflare` and follow Wrangler's sign-in prompts. The worker is not deployed by publishing the website to Pages. After deployment, use the Worker settings page to add the secrets listed below, then set `VITE_WORKER_API_URL` in the Pages build settings to the Worker’s public HTTPS address and redeploy Pages. See [META_PUBLISHING_SETUP.md](META_PUBLISHING_SETUP.md) for the Meta app steps.

## Server secrets and settings

Set these in the worker host's private environment or secret manager. Never put them in the Vite site, a `VITE_` variable, a committed file, or chat.

| Name | Value |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SECRET_KEY` | Supabase server secret key; a legacy `SUPABASE_SERVICE_ROLE_KEY` is also accepted |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `GOOGLE_REDIRECT_URI` | Exact worker callback, for example `https://your-worker-host/oauth/youtube/callback`; add the same URL to the Google Web application OAuth client |
| `DAYFRAME_WEB_APP_ORIGINS` | Comma-separated exact website origins allowed to start OAuth, such as local `http://127.0.0.1:5173` and the hosted HTTPS site |
| `DAYFRAME_TOKEN_ENCRYPTION_KEY` | 64-character hexadecimal AES key; generate a separate key for this worker deployment |
| `DAYFRAME_WORKER_ENABLED` | Set to `true` only after applying migrations, configuring OAuth, and completing staging checks |
| `META_APP_ID` | Meta app ID for Facebook Login and Instagram publishing |
| `META_APP_SECRET` | Meta app secret; save as a Worker secret |
| `META_REDIRECT_URI` | `https://grl-creations-publisher.gopinath-it89.workers.dev/oauth/meta/callback` |
| `THREADS_APP_ID` | Threads app ID |
| `THREADS_APP_SECRET` | Threads app secret; save as a Worker secret |
| `THREADS_REDIRECT_URI` | `https://grl-creations-publisher.gopinath-it89.workers.dev/oauth/meta/callback` |
| `WORKER_POLL_MS` | Optional queue interval, minimum 5,000 ms; default 15,000 ms |
| `WORKER_LEASE_SECONDS` | Optional job lease, from 120 to 3,600 seconds; default 600 |
| `PORT` | Optional health port supplied by the host; default 4180 |

For Cloudflare, add the Worker values in **Workers & Pages → your Worker → Settings → Variables and Secrets**. `PORT` and `WORKER_POLL_MS` apply only to the Node worker and are not needed by the Cron based Cloudflare entry point.

The worker uses the same encryption key to refresh and save tokens. Back it up in the host secret manager; losing it makes stored provider credentials unreadable. Rotate it only with a migration procedure for all encrypted account credentials.

Set `VITE_WORKER_API_URL` to the worker's HTTPS base address in the website host's build settings. This value is public; it is only an address. The website calls the provider's `/oauth/.../start` route with the signed-in Supabase access token. The worker checks that token and workspace membership, stores a single-use OAuth state, then returns to the allowed website after authorization. Keep Meta app secrets in the Worker only.

## AI-assisted drafting

The `/ai/youtube-copy` and `/ai/video-summary` routes use the Worker's `AI` binding declared in `worker/wrangler.toml`; no AI key or credential is placed in the website. Keep `DAYFRAME_WEB_APP_ORIGINS` in sync with the hosted website origin, or these routes return 403. Both routes verify the signed-in Supabase access token and workspace membership before calling Cloudflare AI.

Video analysis (`/ai/video-summary`) accepts exactly three JPEG frame samples from one library video. It sends those sampled frames and the filename to `@cf/google/gemma-4-26b-a4b-it` and drafts a summary, title, and description together. Video audio is not analyzed. The route caps request size and frame data, and checks the returned text against YouTube limits (title under 100 characters without angle brackets, description under 5,000 UTF-8 bytes without angle brackets). AI calls happen only when the user clicks an AI action; nothing calls them automatically. Cloudflare AI usage counts against the account's Workers AI allowance and may incur charges, so review the limits before encouraging heavy use.

## Local developer start

After setting the environment variables in the current PowerShell session, run `npm run worker` from the project folder. The worker exits at startup if required secrets are missing or `DAYFRAME_WORKER_ENABLED` is not exactly `true`. To stop it, press **Ctrl+C** in that terminal.

This is a developer path only. Use a Google **Web application** OAuth client for the hosted callback; the local desktop client in `.env.example` is separate. Do not copy a real Supabase secret or Google OAuth secret into a browser `.env` file. Before hosting, apply all migrations from `supabase/migrations/` in timestamp order and verify worker RPC denial for unauthenticated and ordinary user roles, OAuth state replay rejection, workspace ownership checks, job leases, ambiguous upload recovery, account reconnect, and provider status reconciliation in a disposable project.
