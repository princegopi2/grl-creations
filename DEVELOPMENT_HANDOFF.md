# Continue GRL Creations in another coding tool

## Shared project

The private GitHub repository is the source of truth: <https://github.com/princegopi2/grl-creations>. Open this same folder in the other coding tool when it runs on this Windows computer. If the other tool uses a separate clone, pull before editing and push changes before returning here. GitHub does not automatically merge simultaneous edits, so work in one tool at a time.

Never upload `.env`, media from `data/`, access tokens, OAuth secrets, Supabase service keys, Cloudflare secrets, or a FreeLLMAPI unified key to GitHub or a chat. The repository's `.gitignore` excludes local secrets and media.

## What FreeLLMAPI does

FreeLLMAPI is a local model gateway. It provides an API that compatible coding agents can use; it does not itself synchronize or host this app's source code. The coding agent still needs to open the project folder or clone this repository. Use the installed FreeLLMAPI service as the model provider and configure the coding agent separately; the FreeLLMAPI app alone is not a code editor.

If using the Codex CLI with a FreeLLMAPI desktop install, use the gateway URL shown by that installed version and its one-time `launch-codex` command. The FreeLLMAPI documentation also offers a `setup-codex` command for the CLI configuration. Do not assume that configuring Codex CLI changes the model used by the Codex desktop app.

For a server install, the documented OpenAI-compatible base URL is `http://localhost:3001/v1`; the Codex CLI setup command can first be previewed with `--dry-run`. The unified key belongs only in the local agent configuration or environment—not in this repository. Follow the setup instructions for the exact FreeLLMAPI version installed on the machine.

## Safe handoff

1. Save or commit the current work before switching assistants.
2. Open this folder in the next coding tool, or clone the private repository.
3. Ask it to read `AGENTS.md`, `README.md`, and the relevant setup guide before editing.
4. Ask for a summary of changes and inspect `git status` before switching back.
5. Avoid simultaneous editing in two separate clones; commit and pull between tools.

## Current pause points

- The site is deployed at [grlcreations.dpdns.org](https://grlcreations.dpdns.org/).
- Instagram API publishing needs an eligible professional account and Meta app configuration.
- fal.ai video generation is not configured. The user has set a $0 monthly budget for now; keep in-app generation disabled and do not create API jobs.
