# GRL Creations hosting plan on a tight budget

**Reviewed:** 11 November 2026. Goal: keep early online testing at $0 and avoid a custom domain or paid hosting until the personal workflow is proven. Free quotas and terms can change; check provider dashboards before storing important files.

## Pilot storage policy

- Treat the user's proposal as a **100 MB total active video-storage quota per account** (not 100 MB forever), with a 50 MB maximum per video while using Supabase Free. For 10 pilot users, the worst-case retained source media is about 1 GB, using the full free storage quota; do not add 10 users before monitoring and load-checking storage.
- Delete a source video object after every selected platform confirms that its upload or provider-side schedule was accepted. Keep only the small delivery record needed to show status and prevent duplicate posts.
- Automatically expire delivery records and any unposted source video after 7 days. Limit scheduled dates to that retention window; show the user a warning before a failed upload expires. If a platform upload is partial/uncertain, retain it only until expiry and never blindly retry an uncertain upload.
- Store media in Supabase's private bucket with server-enforced per-user quotas. Do not use the website host's disk for videos. If the 50 MB per-file or 1 GB total limit becomes restrictive, move the storage adapter to R2 later. The seven-day rule is useful for privacy and cost, but it does not replace backups for database records or a visible cleanup status.

## Recommended first version

- **Website/PWA:** Cloudflare Pages, using its free `pages.dev` address.
- **Sign-in and app records:** Supabase Free for Auth and Postgres. This reuses the app's existing Supabase integration and lets a future Android app use the same backend.
- **Video files:** Supabase Free private Storage for the first pilot. It reuses the current secure upload flow, with a 50 MB per-file cap and 1 GB total storage. A future storage adapter can move media to R2 without changing the app's database records.
- **OAuth callback and scheduler:** Cloudflare Workers Free with Cron Triggers. The current Node worker needs a Cloudflare `fetch`/`scheduled` entry point. Free Cron has a 10 ms CPU allowance and 15 minute wall-time limit per run, so this is a personal pilot with best-effort scheduling, not a reliability promise for a paid product.
- **Domain:** none initially. The free host URL is enough for staging; a custom domain can be added later if its yearly price fits the budget.

## Cost and tradeoffs

| Stage | Expected hosting cost | Limits to plan around |
| --- | ---: | --- |
| Personal test / early pilot | $0 within free quotas | Supabase Free provides 1 GB Storage and caps individual videos at 50 MB; projects may pause after a week of low activity. Cloudflare Workers Free has strict Cron runtime limits. |
| If media exceeds Supabase Free limits | R2 usage-based; monitor first | R2 currently includes 10 GB-month and free egress; request charges can apply above its included allowance. |
| Dependable customer product | Not realistically $10/year | Always-on reliability, larger video storage, backups, provider review, support and monitoring require a budget. Upgrade only after the pilot shows actual usage and revenue potential. |

This avoids the Supabase Pro subscription and a paid Render worker for now. It does **not** mean unlimited free storage or guaranteed delivery. If free-tier limits are reached, we can add R2 or another storage adapter later. YouTube API quotas and account approvals are separate from hosting.

## Build sequence

1. Keep the local copy only as a development fallback; treat the online service as the product target.
2. Use Supabase Free for staging sign-in, PostgreSQL, and private Storage; keep individual clips below 50 MB.
3. Deploy the PWA to Cloudflare Pages and connect it to the staging backend.
4. Port OAuth callbacks and scheduled YouTube uploads to Cloudflare Workers. Test off-device posting, timeouts, retries, and duplicate prevention with a private test channel.
5. Add R2 behind a storage adapter only if the Supabase Free limits are restrictive; monitor usage before inviting more pilot users.
6. Keep the personal pilot on free tiers only while it fits their limits. Do not promise scheduled reliability or sell customer accounts until the worker, storage, platform approvals and recovery behavior have been validated and funded.

## Provider limits checked

- [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits/)
- [Cloudflare Workers limits, Cron runtime and body-size limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Cloudflare R2 pricing and free allowance (future option)](https://developers.cloudflare.com/r2/pricing/)
- [Supabase pricing and quotas](https://supabase.com/pricing)
- [Supabase free-project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
- [Supabase Storage file-size limits](https://supabase.com/docs/guides/storage/uploads/file-limits)
