# Set up a disposable Supabase staging project

This guide connects GRL Creations's optional cloud workspace to a test Supabase project. It does not enable social publishing, and it is not a production setup. Do not upload private or irreplaceable videos during staging.

## Before you start

- Sign in to [Supabase](https://supabase.com/) and create a **Free** project for GRL Creations staging. Give it a recognizable name such as `dayframe-staging`.
- Save the database password somewhere private. GRL Creations does not need this password.
- Choose a region near you. Wait for the project status to show **Healthy** before continuing.
- On the Free plan, a single uploaded file cannot be larger than 50 MB. Keep the test video below that size. Free projects can pause after a week of low activity, so this is for testing, not dependable hosting.

## Apply GRL Creations's database setup

1. In the Supabase dashboard, open the new project and select **SQL Editor**.
2. In GRL Creations's project folder, open `supabase/migrations/20261111000100_initial_cloud_schema.sql` in a text editor. Copy the whole file.
3. In SQL Editor, choose a new query, paste the SQL, and select **Run**. Continue only if the editor reports success.
4. Repeat steps 2 and 3 for each remaining file, in this order:

   1. `20261111000200_publish_queue_functions.sql`
   2. `20261111000300_import_id_grants.sql`
   3. `20261111000400_delete_workspace.sql`
   4. `20261111000500_validate_youtube_metadata.sql`
   5. `20261111000600_detach_video_from_drafts.sql`
   6. `20261111000700_publish_worker_rpc.sql`
   7. `20261111000800_preserve_scheduled_delivery_state.sql`
   8. `20261111000900_worker_youtube_context.sql`
   9. `20261111001000_youtube_oauth_state.sql`
   10. `20261111001100_cloud_youtube_scheduling.sql`

5. Open **Table Editor**. Confirm that tables such as `workspaces`, `workspace_members`, `videos`, `posts`, and `post_deliveries` are present. The first migration also creates a **private** Storage bucket named `dayframe-media`.

If any migration reports an error, stop and keep the full error message. Do not skip that migration or try to fix the SQL by guessing; later files depend on earlier ones.

## Configure email sign-in

1. Open **Authentication → URL Configuration**.
2. While testing locally, add `http://127.0.0.1:5173` and `http://localhost:5173` to the allowed redirect URLs. Keep the existing dashboard defaults.
3. In **Authentication → Providers → Email**, make sure email sign-in is enabled. The app uses an email sign-in link.
4. For the first test, use an email account you can open and do not invite other people to this staging workspace.

## Connect the local GRL Creations app

1. Open the GRL Creations project folder in File Explorer.
2. Copy `.env.example` in that folder and name the copy `.env`.
3. Open `.env` in Notepad. In Supabase, open **Connect** or **Settings → API Keys** and copy the **Project URL** and **publishable** key into these two lines:

   ```text
   VITE_SUPABASE_URL=paste-the-project-url-here
   VITE_SUPABASE_PUBLISHABLE_KEY=paste-the-publishable-key-here
   ```

4. Leave `VITE_CLOUD_MAX_VIDEO_BYTES=52428800` as-is for the Free plan (50 MB). Save `.env` and close Notepad.
5. Never paste a Supabase secret or `service_role` key into this file, into a `VITE_` setting, or into chat. The browser publishable key is designed to be public; the database access policies are what restrict each user's data.
6. Close any running GRL Creations window/service, then start it again with the usual **Start GRL Creations** shortcut. The app reads `.env` when it starts.
7. In GRL Creations, request a sign-in link, open that email, return to GRL Creations, and create a test workspace.
8. Upload one disposable video smaller than 50 MB, save a draft plan, then open the same local address in another browser profile and verify a different sign-in cannot see the first workspace. Do not move valuable local videos into cloud storage yet.

If the project URL or key was pasted incorrectly, close GRL Creations, correct `.env`, and restart. Never post a screenshot that shows the key.

## Important limits

- This only tests shared sign-in, workspace data, private video storage, and post planning. Cloud posting is disabled; there is no hosted scheduler or social-account authorization in this setup.
- Local videos stay on this PC unless you explicitly use GRL Creations's local-data copy flow. That copy does not delete the local files.
- Free Supabase projects have limited file storage and can pause after inactivity. Check current plan limits before uploading more. Free projects currently cap each file at 50 MB; larger video uploads require a paid plan and a reviewed configuration.
- These migrations and the cloud flows still need a proper live staging review, especially workspace isolation, upload rules, copy recovery, and deletion. Do not use this project for customers or production data.

## Official Supabase references

- [Create a project](https://supabase.com/docs/guides/platform/projects)
- [API keys and the browser publishable key](https://supabase.com/docs/guides/getting-started/api-keys)
- [Authentication redirect URLs](https://supabase.com/docs/guides/auth/redirect-urls)
- [Storage upload file-size limits](https://supabase.com/docs/guides/storage/uploads/file-limits)
- [Free project inactivity pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
