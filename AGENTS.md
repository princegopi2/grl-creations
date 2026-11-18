# GRL Creations development notes

## Project purpose

GRL Creations is a responsive video library and social publishing workspace. It has a local Windows prototype and a hosted Cloudflare Pages + Supabase + Cloudflare Worker deployment. Keep the hosted app usable without relying on the user's laptop being online.

## Before changing code

- Read `README.md` and the relevant setup guide before changing cloud, OAuth, database, or publishing behavior.
- Treat `.env`, Cloudflare secrets, Supabase service keys, OAuth client secrets, access tokens, and FreeLLMAPI keys as private. Never print them, paste them into chat, put them in `VITE_` variables, or commit them.
- `.env.example` contains placeholders only. Keep `.env`, `/data`, `node_modules`, `dist`, and `.wrangler` out of Git.
- AI video generation is currently not enabled. The user's approved monthly fal.ai budget is $0; do not configure billing, add a fal.ai API key, or submit generation requests unless the user changes that instruction.
- Do not publish real social videos, change OAuth permissions, run database migrations, or deploy cloud changes unless the user explicitly asks for that action in the active conversation.
- Preserve the user's existing uncommitted changes. Avoid destructive Git commands, force pushes, and rewriting history.

## Architecture pointers

- `src/App.tsx`: main workspace and navigation.
- `src/local-store.ts` and `server/`: local Windows prototype.
- `src/cloud-store.ts`, `src/cloud-client.ts`, and `src/CloudGate.tsx`: hosted data/auth access.
- `worker/cloudflare.mjs`: cloud OAuth and scheduled publishing worker.
- `supabase/migrations/`: ordered database migrations. A migration file is not applied until run against the intended Supabase project.
- `CLOUD_WEBSITE_SETUP.md`, `CLOUD_WORKER_SETUP.md`, `SUPABASE_STAGING_SETUP.md`, and `META_PUBLISHING_SETUP.md`: deployment and service configuration.

## Working across coding assistants

- Use this checkout or clone the private GitHub repository. GitHub is the shared source of truth; it does not live-sync independent clones.
- Only one assistant should edit this checkout at a time. Before switching tools, inspect `git status`, commit or preserve the current changes, then pull before editing from a separate clone.
- Do not commit, push, or deploy unless the user asks. If asked, inspect the full diff and confirm that secrets and local media are excluded first.

## Development commands

- `npm run dev` starts the local prototype.
- `npm run build` compiles the hosted frontend.
- `npm run worker` starts the local worker emulator.
- `npm run worker:deploy:cloudflare` deploys the Cloudflare Worker; this is an external change and requires a user request.
