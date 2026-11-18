# Meta video publishing setup for GRL Creations

GRL Creations now has server-side delivery paths for Facebook Page Reels, Instagram Reels, and Threads video posts. Each selected account gets its own queued delivery. YouTube remains provider-scheduled; the Meta worker sends a post when its due time arrives. The worker runs in Cloudflare, so your laptop can be off.

## What is needed before connecting accounts

1. A Meta developer app with Facebook Login, Instagram Graph API, and Threads API enabled.
2. The Facebook Page you want to publish to must be managed by the Facebook account you authorize.
3. Instagram publishing requires an Instagram professional Creator or Business account linked to a Facebook Page.
4. Threads requires a Threads account.
5. Apply `supabase/migrations/20261112000100_meta_publishing.sql` in the Supabase SQL Editor before using Meta accounts. It adds Threads to platform records, enables queued multi-platform deliveries, and creates the private, single-use OAuth state functions used by the worker.

## Meta developer app values

Use this exact callback in the Meta app's Facebook Login **Valid OAuth Redirect URIs** and Threads OAuth redirect settings:

`https://grl-creations-publisher.gopinath-it89.workers.dev/oauth/meta/callback`

The app needs these permissions for the current video workflows:

- Facebook Page and Instagram: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, and `instagram_content_publish`.
- Threads: `threads_basic` and `threads_content_publish`.

When the app is in Development mode, only app admins, developers, testers, and other allowed test roles can authorize it. To let people outside the app roles connect accounts, Meta may require App Review and Advanced Access for the publishing permissions. Meta approval is separate from GRL Creations code deployment.

## Save the app values in Cloudflare

In Cloudflare, open **Workers & Pages → grl-creations-publisher → Settings → Variables and Secrets**. Add the IDs and callback addresses as variables, and save the two app secrets as secrets:

| Setting | Type | Value |
| --- | --- | --- |
| `META_APP_ID` | Variable | Meta app ID for Facebook Login and Instagram |
| `META_APP_SECRET` | Secret | Meta app secret |
| `META_REDIRECT_URI` | Variable | `https://grl-creations-publisher.gopinath-it89.workers.dev/oauth/meta/callback` |
| `THREADS_APP_ID` | Variable | Threads app ID shown in the Threads API setup |
| `THREADS_APP_SECRET` | Secret | Threads app secret |
| `THREADS_REDIRECT_URI` | Variable | `https://grl-creations-publisher.gopinath-it89.workers.dev/oauth/meta/callback` |

Do not put app secrets, Supabase server keys, or the token encryption key in the website, `.env`, or chat. After saving these settings, the worker must be redeployed. The Worker already uses Graph API `v26.0` for Facebook and Instagram; Threads uses `graph.threads.net` `v1.0`.

## Connect a profile in GRL Creations

1. Open the hosted GRL Creations website and sign in.
2. Go to **Accounts** and add a profile.
3. For Facebook, type the exact Facebook Page name. For Instagram or Threads, type the exact username; `@` is optional.
4. Save the profile, then choose **Connect Facebook**, **Connect Instagram**, or **Connect Threads** beside it.
5. Sign in on Meta’s own authorization screen and allow the listed publishing access for the account you intend to connect.
6. Return to GRL Creations and confirm that the intended profile shows **Connected**.
7. In the post composer, select the video and one or more connected profiles, set a future time, and enable automatic publishing.

The worker matches the selected Page name or username to the profile label. If the name does not match, edit the profile label and reconnect. Instagram account discovery is through its linked Facebook Page.

## Publishing behavior and video constraints

- Instagram publishes Reels; Facebook publishes Page Reels; Threads publishes a video post.
- These integrations publish at the due time rather than scheduling a future native post inside Meta.
- Meta reads the video from a short-lived, private Supabase download link while it is being processed.
- The video stays in the GRL Creations library until all selected platform deliveries report acceptance. Then the existing cloud cleanup job removes the source video.
- Publishing one source file to multiple services does not guarantee that the platforms accept the same aspect ratio, length, codec, or size. Meta returns errors in the delivery card when a format or permission is rejected.
- Keep the first real test private or otherwise low risk and check the Facebook Page, Instagram profile, or Threads profile after the worker reports success. Do not retry a delivery marked as needing review until you confirm whether it appeared; that avoids accidental duplicates.

## Reference

- [FacelessReels](https://www.facelessreels.com/) currently describes automatic posting to Instagram, TikTok, and YouTube on its public homepage. Its workflow is connect accounts, then let its hosted service post on the schedule.
- Meta's [Instagram API Reels publishing guide](https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api) uses a reachable video URL, waits for the container to finish processing, then publishes it.
- Meta's [Facebook API Reels publishing guide](https://www.postman.com/meta/facebook/documentation/r56bjfd/facebook-api) initializes a Page Reel upload, transfers the video, then finishes the publish step.
- Meta's [Threads API guide](https://www.postman.com/meta/threads/documentation/dht3nzz/threads-api) creates a video container from a reachable URL and then publishes the container.
