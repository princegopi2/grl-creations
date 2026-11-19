# GRL Creations

GRL Creations is a fresh creator workspace built as one responsive website for Windows and Android. The current local prototype has a small API and database on the Windows computer, so the browser interface stores videos and post plans outside browser-only storage. A hosted deployment can later serve the same website to both devices.

## Run on Windows

Install Node.js 24 or newer, then double-click **Start GRL Creations.bat**. It installs the app packages if needed, starts the local service, and opens GRL Creations in your browser. Leave the terminal window open while using the app; close it when you are finished.

If GRL Creations is already running, **Start GRL Creations.bat** opens another browser tab when the service is current. If it detects an older service, it prints the safe update steps. To load service changes, first allow any in-progress YouTube upload to finish, press **Ctrl+C in the existing GRL Creations terminal**, then double-click **Start GRL Creations.bat** again.

You can also run it from PowerShell in this folder:

```powershell
npm install
npm run dev
```

Open the local address printed by Vite. The API listens only on this computer. By default, video files and the local database are saved in the ignored `data/` folder. Before adding videos, you can copy `.env.example` to `.env` and set `DAYFRAME_DATA_DIR=D:\GRLCreationsData` to use a folder on another drive. The app does not move an existing library when this setting changes, so do not change it after saving videos unless you have safely moved the full data folder while GRL Creations is closed. Use **Settings → Download backup** to save them together; keep the `.env` encryption key separately if YouTube is connected.

## Current capabilities

- Overview dashboard, weekly calendar, video library, AI Studio prompt drafts, account setup guide, and settings.
- A first-use checklist guides the user through adding a video, creating an account profile, and saving a post plan; its progress follows the saved data.
- Save reusable prompt drafts in AI Studio and import finished videos through the library. In-app video generation is not connected yet; it needs a supported generation API and provider credentials. Do not rely on third-party free quotas until their API access and terms are confirmed.
- Upload and preview MP4, MOV, M4V, or WebM videos (up to 2 GB each); local uploads are rejected if they would leave less than 1 GB free on the storage drive.
- Save drafts and dated post plans with captions and a selected video.
- Save multiple named account profiles across platforms, assign one plan to profiles on different networks, and track each destination separately. YouTube profiles can connect through Google OAuth.
- Use **Reuse video** on a saved plan to start a separate draft with the same video and starting caption. The original plan stays unchanged; review the target profiles, caption, and schedule before saving.
- Persist local data in SQLite and video files on disk; the app offers to preserve any data left in its earlier browser storage.
- Responsive layout and an Android-ready PWA manifest with standard 192/512 pixel icons. After hosting over HTTPS, the same site can be installed from Android Chrome; it shares the same account and data service as the website.
- Uses a six-section bottom navigation on phone-sized screens so Settings remains reachable and the content gets the full viewport width.
- Shows an **Install app** action when the browser offers PWA installation; the service worker caches only the app shell and public static assets, never API responses or video files.
- Settings explains the Android browser-menu install steps for browsers that do not show an automatic install prompt.
- **Settings → Download backup** creates a ZIP with a consistent SQLite snapshot, local videos, and restore notes. Keep the archive secure; the database contains encrypted YouTube tokens, and the `.env` encryption key is not included.
- Local Settings shows the exact data folder, how much space the video library uses, and the free space on that drive.

## Current limits

This is still a local prototype. After configuring your own Google OAuth client, you can either choose **Upload & schedule** and confirm a single YouTube upload, or enable **Automatically upload and schedule on YouTube** when saving a dated post. The opt-in local worker checks every 15 seconds and begins uploading planned YouTube deliveries soon after save; YouTube keeps each video private until the selected publish time. While the GRL Creations service is running, it also checks queued YouTube upload status periodically; while the browser is visible, GRL Creations refreshes local delivery records every 15 seconds. Keep the GRL Creations service running, and keep this PC awake and online until the upload completes. If the service misses the selected publish time, GRL Creations marks that delivery failed instead of publishing it late. Use **Refresh status** to reconcile remote processing and publication status. If an upload response is interrupted, GRL Creations blocks a blind retry to reduce duplicate uploads; check YouTube Studio first. Use **Settings → Download backup** to save local plans and media before moving or repairing the project. The restore guide is inside the archive; retain the encryption key from `.env` separately to preserve YouTube authorization. Instagram, Facebook, and TikTok publishing, cloud publishing, and Android cloud sync are not active. AI Studio saves prompt drafts; in-app generation needs a supported provider API and has not been connected. Never enter social passwords. Local metadata now uses the `better-sqlite3` package; cloud SaaS still needs a managed PostgreSQL service and private media storage. The `data/` folder is not committed to Git.

## Optional YouTube account connection (developer setup required)

The local YouTube OAuth connector uses Google's official desktop-app flow. It uses PKCE, asks only for YouTube read/upload access, and encrypts saved tokens with AES-256-GCM. Connecting an account does not upload a video. Uploads begin only after you confirm **Upload & schedule** or save a dated post with the automatic YouTube option checked. If Google rejects a revoked refresh token, GRL Creations marks the profile **Reconnect required**, pauses unsubmitted deliveries, and offers a reconnect action; uploads already accepted by YouTube remain available for status checks after reconnecting.

1. In Google Cloud Console, create a project, enable **YouTube Data API v3**, configure the OAuth consent screen, and add your Google account as a test user.
2. Create an OAuth client with application type **Desktop app**. Keep the client values private; do not paste them into chat or commit them.
3. Copy `.env.example` to `.env` in this project folder and add the client ID and secret.
4. In PowerShell, generate a key by running these two lines, then put the printed 64-character result in `.env` as `DAYFRAME_TOKEN_ENCRYPTION_KEY`:

   ```powershell
   $bytes = [byte[]]::new(32)
   [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   [BitConverter]::ToString($bytes).Replace('-', '').ToLower()
   ```

5. Restart `npm run dev`, add a YouTube account profile in GRL Creations, then choose **Connect YouTube**. Google opens in your browser and returns to the app through a temporary loopback address.

This connector is for local development. A public cloud product needs a web-application OAuth client, a verified consent screen where required, and a managed key vault. Google also controls the project's API quota and may require verification before broader distribution.

## Optional cloud workspace mode (early development)

Cloud mode stores account profiles, post plans, and private video files in a Supabase project so signed-in devices can share them. It does **not** turn on social authorization or automatic publishing; those still require a hosted OAuth service and publishing worker. Do not use a customer production project yet.

If you do not already have a Supabase project, follow [the step-by-step disposable staging setup](SUPABASE_STAGING_SETUP.md) first. It walks through creating a Free test project, applying the eleven migrations in order, setting up email sign-in, and connecting the local app without exposing a secret key.

1. Create a Supabase project and open its SQL Editor.
2. Apply every SQL file under `supabase/migrations/` in timestamp order. These migrations are an early blueprint and have not yet been verified against a live project.
3. In the Supabase Auth URL settings, allow the local app address printed by `npm run dev` as a redirect URL (usually `http://127.0.0.1:5173`). Configure email sign-in for magic links.
4. Copy `.env.example` to `.env`, then set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` from the project's API settings. The publishable key is intended for browser use with RLS. Never put a secret/service-role key in a `VITE_` variable or in this app.
5. Restart GRL Creations. When both cloud settings are present, it opens the sign-in flow; otherwise it keeps using the local prototype. Create a workspace, then upload new videos there. Local videos and plans are not copied automatically.

Cloud video uploads use the provider's resumable transfer protocol and the app's private workspace-scoped bucket. Each workspace's rows and video paths are protected by RLS. Cloud mode currently supports cloud video storage, account-profile labels, and draft/scheduled post plans. The default cloud file-size guard is 50 MB per video for the Supabase Free tier; the account quota is 1 GB of total stored video, enforced by the database after applying `supabase/migrations/20261118000100_storage_quota_and_video_rename.sql`. Keep the per-file limit and the account total distinct. After upgrading and validating large uploads, set `VITE_CLOUD_MAX_VIDEO_BYTES=2147483648` to use GRL Creations's 2 GiB application per-file limit; the plan itself must also allow such files. The local backup download and local YouTube OAuth remain available only in local mode. Cross-device access requires a reachable hosted website; a website opened from `localhost` on Android points to the phone itself.

Workspace owners can request permanent workspace deletion in **Settings**. GRL Creations asks for confirmation and the exact workspace name, refuses deletion if a delivery is queued, active, or uncertain, removes cloud files through the Storage API, and checks that no workspace media remains before deleting the workspace. Already-published posts remain on their social platforms. If storage removal is interrupted, the workspace remains available so deletion can be retried. This flow is implemented but has not yet been verified against a live Supabase project.

When cloud mode is running on the same Windows PC as the local GRL Creations service, open **Settings → Review local data** to inspect the local library, then choose **Copy local data to this cloud workspace**. This copies videos, account profile labels, post plans, and saved AI prompt drafts; it never deletes local data. Connected social logins and publishing history are not transferred. Plans with a future date and an attached video stay scheduled as plans, but automatic publishing remains off; overdue or incomplete schedules become drafts. Posts that may already have published or have an uncertain delivery are skipped. The preview identifies videos over the configured per-file cloud limit; those stay local, and dependent plans are copied as drafts. The copy can be retried after an interruption, and it is not yet a general ongoing sync or a verified live-project migration.

## Website and Android direction

The website should remain the main product and shared interface. When a supported browser offers installation, use **Install app** or its browser menu to add the PWA. For personal Android use, install it after it is hosted on HTTPS. If Play Store distribution is needed later, wrap that same site as a Trusted Web Activity; this avoids maintaining a separate Android UI. Both will share sign-in, database, and media storage only after the hosted backend exists. The local install prompt does not make this PC-based prototype sync with a phone. A paid shared-hosting plan is not needed for this local stage.

For a step-by-step staging deployment, see [CLOUD_WEBSITE_SETUP.md](./CLOUD_WEBSITE_SETUP.md). It covers the static website host, Supabase environment settings, email redirects, and the features that remain local-only.

## Safe next stages

1. Run the local prototype and confirm the library and calendar workflow.
2. Add sign-in, PostgreSQL, protected cloud video storage, and a durable job queue.
3. Add official social APIs one platform at a time, starting with YouTube or eligible Meta accounts; platform approval and publishing limits apply.
4. Add video-generation providers only after API access, daily limits, and commercial rights are confirmed. Until then, import generated video files manually.
5. Add Android installation from the hosted PWA, then consider Play Store packaging.
