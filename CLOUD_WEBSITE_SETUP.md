# Put GRL Creations on the web

This is the hosting checklist for GRL Creations' responsive website/PWA, which can also be installed on Windows and Android. Cloudflare Pages serves the website; Supabase Free provides sign-in, the shared database, and private video storage for the pilot. A Cloudflare Worker entry point now exists, but until it is deployed and validated, cloud scheduled posts remain plans only.

## Before creating the website

1. Create a **disposable Supabase Free project** for staging; no paid plan is needed for the first test.
2. In its SQL Editor, apply **every** file in `supabase/migrations/` in timestamp order. These migrations and the importer have not yet been validated against a live project.
3. From the Supabase project, note the Project URL and the **publishable** API key. Never use a secret or service-role key in the browser build. Publishable keys are visible in the website bundle and are safe only with the app’s RLS rules enabled and verified.
4. Create a **private GitHub repository** for this project and push this project folder to it. Do not commit `.env`, local `data/`, real videos, or OAuth secrets.

## Configure Cloudflare Pages

1. In Cloudflare, create a Pages project connected to the private GitHub repository.
2. Use these build settings:

   - Framework preset: **React (Vite)**
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Root directory: `/`

3. Add these environment variables in the Pages project’s build settings for both Production and Preview:

   - `NODE_VERSION` = `24`
   - `VITE_SUPABASE_URL` = the Supabase Project URL
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = the Supabase publishable key
   - `VITE_WORKER_API_URL` = the public HTTPS base address of the GRL Creations worker (only after it is deployed)
   - `VITE_CLOUD_MAX_VIDEO_BYTES` = `52428800` for Supabase Free's 50 MB per-video limit. The stored-video quota is 1 GB per account, enforced by the database after migration `20261118000100_storage_quota_and_video_rename.sql` is applied; keep this per-file setting distinct from the account total.

   Vite embeds `VITE_` settings when it builds the website, so configure them before each deployment. Do not add a Supabase secret key or `GOOGLE_CLIENT_SECRET` as a `VITE_` variable.

4. Save and deploy. Pages assigns an HTTPS address similar to `https://your-project.pages.dev`.
5. In Supabase **Authentication → URL Configuration**, set **Site URL** to the new Pages address and add that exact address as an allowed redirect URL. Keep the local development addresses `http://127.0.0.1:5173` and `http://localhost:5173` in the allow-list while local development is needed.
6. Open the Pages address, sign in with the same email used for staging, create a workspace, and try one small private test video and draft post.
7. On Android, open that HTTPS address in Chrome and choose **Install app** or **Add to Home screen**. Sign in with the same email to see the same cloud workspace.

Cloudflare’s official Vite settings use `npm run build` and `dist`, and Pages serves the root page for unmatched routes in a single-page app. Supabase requires the post-sign-in destination to be listed as an allowed redirect. See [Cloudflare build settings](https://developers.cloudflare.com/pages/configuration/build-configuration/), [Cloudflare Pages SPA behavior](https://developers.cloudflare.com/pages/configuration/serving-pages/), and [Supabase Auth redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls).

The build copies `public/_headers` into `dist/_headers`. Cloudflare Pages applies those baseline browser-security headers to static responses. If Pages Functions are added later, set the same headers directly in the function responses because `_headers` rules do not apply to function responses. See [Cloudflare Pages custom headers](https://developers.cloudflare.com/pages/configuration/headers/).

## What this provides, and what it does not

- The hosted site can share cloud videos, account-profile labels, post plans, and AI prompt drafts across the Windows browser and Android PWA.
- The local Windows website and local API remain separate. The hosted Pages website does not include the Windows SQLite service.
- To copy the local library into cloud storage, run cloud mode locally on the same Windows PC as the local GRL Creations service, then use **Settings → Review local data**. The importer cannot reach the PC’s local database from the hosted Pages website.
- The existing cloud app supports email-link sign-in and cloud storage. Social account connections and automatic publishing require the separate Cloudflare Worker and provider OAuth setup, which have not been deployed or validated yet.
- Do not deploy real customer data or sell access until the migrations, RLS isolation, storage access, backups, and account deletion have been validated against a disposable live project.

For automatic deployments, Git integration is the recommended path. Cloudflare also offers Direct Upload for a locally built `dist` folder, but a Direct Upload Pages project cannot later be converted to Git integration; create a separate Git-integrated project if that deployment type is needed later. See [Cloudflare Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/).
