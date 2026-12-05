# Abyss deploy bot

Abyss's Discord deployment bot: it publishes a static site and replies with its live URL, and its in-bot scheduler publishes the production build of [`akilesh-him/abyss`](https://github.com/akilesh-him/abyss) to **Cloudflare Pages**, **Surge.sh**, and **Wasmer Edge** every hour, posting each run to a Discord channel. It runs as an always-on **Render web service**, so the interaction endpoint and the schedule stay up.

```
/deploy provider:cloudflare  file:site.zip  project_name:my-portfolio
→ ✅ Deployed to Cloudflare Pages
  https://my-portfolio.pages.dev
```

---

## Why it works on Wasmer Edge

- **No gateway / WebSocket.** There is no `discord.js` client. Discord sends signed HTTP POSTs to `/interactions`; the bot verifies them with `discord-interactions`' `verifyKey()`.
- **No shell subprocesses.** No `wrangler` or `surge` binaries. Every provider is called through its documented REST API with `fetch()`, and Wasmer deployments use `@wasmer/sdk`.
- **Deferred responses.** Deployments take longer than Discord's 3-second limit. The bot immediately answers `type: 5` (`DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE`), uploads in the background, then edits the original message via `PATCH /webhooks/{application_id}/{token}/messages/@original`.
- **Everything in memory.** Attachments are downloaded with `fetch()`, ZIPs are expanded with JSZip, and Surge's tarball is created in memory. Nothing is written to disk, so read-only sandboxes are fine.
- **One small HTTP server.** `src/index.js` uses Node's built-in `http` module, listens on `PORT`, and exposes `POST /interactions` plus `GET /healthz`.

```
Discord ──POST /interactions──▶ verify Ed25519 signature ──▶ allowlist
                                     │
                                     ├─ type 5 (deferred) ──▶ Discord
                                     │
                                     └─ background: download ─▶ unzip ─▶ provider REST API
                                                                         │
                       PATCH @original ◀── live URL / error ◀────────────┘
```

---

## Requirements

- Node.js **20+** (Node 24 recommended; the Wasmer provider needs WebAssembly support).
- A Discord application with a bot token.
- Credentials for at least one provider.
- For Wasmer Edge: the [Wasmer CLI](https://docs.wasmer.io/install).

---

## 1. Create the Discord application

1. Open <https://discord.com/developers/applications> → **New Application**.
2. **General Information**: copy **Application ID** and **Public Key**.
3. **Bot**: reset and copy the **Bot Token**. No privileged intents are required.
4. **OAuth2 → URL Generator**: select scopes `bot` and `applications.commands`, then the **Send Messages** permission. Open the generated URL to invite the bot.
5. Leave **Interactions Endpoint URL** empty until the bot is reachable over HTTPS.

> Discord requires the interaction endpoint to be public HTTPS with a valid certificate. Localhost only works through a tunnel such as `cloudflared` or `ngrok`.

---

## 2. Configure

```bash
npm install
cp .env.example .env
```

Edit `.env`. `ALLOWED_USER_IDS` is **mandatory**: it lists the Discord user IDs allowed to deploy.

```dotenv
ALLOWED_USER_IDS=123456789012345678
```

It is comma-separated. **If it is empty, every `/deploy` is denied** — this is intentional, so a misconfigured bot can never publish sites under your provider credentials.

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DISCORD_APP_ID` | Yes | Application ID; also used in the follow-up webhook URL. |
| `DISCORD_PUBLIC_KEY` | Yes | Verifies every interaction signature. |
| `DISCORD_BOT_TOKEN` | For `npm run register` | Registers slash commands. |
| `DISCORD_GUILD_ID` | No | Register commands in one guild (instant) instead of globally. |
| `ALLOWED_USER_IDS` | Yes | Comma-separated user IDs allowed to deploy. |
| `CLOUDFLARE_API_TOKEN` | For Cloudflare | Needs **Cloudflare Pages: Edit**. |
| `CLOUDFLARE_ACCOUNT_ID` | For Cloudflare | Account that owns the Pages projects. |
| `SURGE_TOKEN` | For Surge | Output of `surge token`. |
| `WASMER_TOKEN` | For Wasmer | Wasmer access token with app/package write access. |
| `WASMER_OWNER` | No | Your Wasmer username; auto-detected from the token if omitted. |
| `SITE_SOURCE_URL` | No | Production build published by `akilesh-him/abyss`, mirrored for Surge/Wasmer and `/deploy-now`. Default `https://abyss-cc.pages.dev`. |
| `DEPLOY_HOURLY_ON_START` | No | Arms the hourly schedule at boot. Default `true`; set `false` to keep it off until `/deploy-hourly action:start`. |
| `WASMER_DEPLOY_HOURS` | No | UTC hour(s) that include Wasmer in an hourly run. Default `*` (every run). |
| `SITE_STATE_PATH` | No | `/deploy-now` daily-limit state file. Default `./.build/site-links-state.json`. |
| `SITE_HOURLY_STATE_PATH` | No | Persisted hourly schedule. Default `./.build/site-links-hourly.json`. |
| `PORT` | No | HTTP port. Default 3000; Wasmer Edge injects its own value. |
| `MAX_UPLOAD_BYTES` | No | Attachment cap. Default 10 MB, hard-capped at 25 MB. |

---

## 3. Provider credentials

### Cloudflare Pages

1. Copy your **Account ID** from the Cloudflare dashboard (Workers & Pages overview, right-hand sidebar).
2. Create a token at <https://dash.cloudflare.com/profile/api-tokens> → **Create Token** → **Custom token**.
3. Permission: **Account → Cloudflare Pages → Edit**. Limit it to your account.
4. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

The bot creates the Pages project on first use (`production_branch: main`) and returns `https://<project_name>.pages.dev`. Uploads use the same Direct Upload flow as wrangler, including Cloudflare's BLAKE3 asset keys — plain SHA-256 hashes would make every asset 404.

Use a Direct Upload project or let the bot create one. A Pages project connected to a Git repository cannot accept direct uploads; Cloudflare rejects those deployments.

### Surge.sh

```bash
npm install -g surge
surge login
surge token
```

Set `SURGE_TOKEN`. Sites are published to `https://<project_name>.surge.sh` using Surge's gzipped-tar deploy API. Surge subdomains are first-come, first-served: if someone else owns the name you will get a `403`. Surge also rate-limits deployments per domain and per account.

### Wasmer Edge

1. Create a token at <https://wasmer.io/settings/access-tokens>.
2. Set `WASMER_TOKEN`; `WASMER_OWNER` is optional (the bot looks up the username from the token).

Each site is packaged with `wasmer/static-web-server` and deployed as its own Wasmer app, returning the app's `*.wasmer.app` URL.

---

## 4. Register the slash command

```bash
npm run register
```

This sends `PUT /applications/{id}/commands` (or `/guilds/{guild_id}/commands`) with:

| Option | Type | Notes |
| --- | --- | --- |
| `provider` | String, required | `cloudflare`, `surge`, `wasmer` |
| `file` | Attachment, required | `.html` / `.htm` or `.zip`, max 10 MB |
| `project_name` | String, optional | Sanitized to lowercase `a-z`, `0-9` and hyphens; max 48 chars |

`/deploy-now` takes a **required** `provider` picked from an autocomplete list (`cloudflare`, `surge`, `wasmer`): it deploys exactly one saved link and is capped at one deployment per link per UTC day. Run `npm run register` after changing the option, then wait for (or bypass with `DISCORD_GUILD_ID`) command propagation.

`PUT` replaces the application's command set. The bot registers `/deploy`, `/deploy-now`, and `/deploy-hourly`. Global commands can take up to an hour to appear everywhere; set `DISCORD_GUILD_ID` for instant guild commands while testing.

---

## 5. Run locally

```bash
npm start
```

In another terminal, expose port 3000:

```bash
cloudflared tunnel --url http://localhost:3000
# or: ngrok http 3000
```

Put the tunnel's HTTPS URL plus `/interactions` into **Discord Developer Portal → General Information → Interactions Endpoint URL**, and save. Discord immediately sends a `PING`; the bot answers with `{"type":1}`.

Then run `/deploy` in your server.

---

## 6. Deploy the bot to Render (always-on web service)

`render.yaml` declares one service, `abyss-bot`: a Node web service that runs `node src/index.js` and is health-checked on `/healthz`. Render keeps that process alive, so `POST /interactions` always has a listener and the hourly timer keeps running.

```bash
# RENDER_API_KEY must be set in .env; every secret is read from .env
# and only ever sent to Render, never printed.
npm run render:setup
```

The script creates or updates the service through the Render API and prints its URL, typically `https://abyss-bot.onrender.com`, plus the environment variables the bot reads (`DEPLOY_HOURLY_ON_START=true` included).

1. In the Render dashboard, confirm the service is **Live**.
2. Set the Discord **Interactions Endpoint URL** to `https://<service host>/interactions` and save; Discord sends a `PING` immediately.
3. `GET https://<service host>/healthz` must answer `{"ok":true,...}`.

`plan: starter` is intentional: Render's free plan stops a web service after 15 idle minutes, which pushes Discord's 3-second handshake into a cold start. Override the instance with `RENDER_WEB_PLAN` and the branch with `RENDER_BRANCH`.

The former two-hour `abyss-deploy` cron job is no longer created. If it still exists in your Render account, delete it: it published the same site on the same top-of-the-hour slot, so the two runs competed for the Wasmer package version.

### Wasmer provider limitation

The Wasmer *deployer* is pinned to `@wasmer/sdk@0.7.1`, which exposes `Wasmer.createPackage()` / `Wasmer.deployApp()`; newer 0.19 releases replaced that API with a sandbox-only one. That SDK instantiates WebAssembly inside the process. Wasmer Edge's own Node runtime is itself WebAssembly-based and may not support nested instantiation, which is one reason the bot runs on Render instead. The error message will say so; nothing crashes or silently succeeds.

---

## How a `/deploy` works

1. Discord POSTs the interaction; the bot verifies `X-Signature-Ed25519` against `DISCORD_PUBLIC_KEY` and rejects timestamps older than 5 minutes.
2. The user allowlist is checked. Unauthorized users get an ephemeral refusal.
3. Provider, attachment type, attachment size, credentials and `project_name` are validated before deferring.
4. The bot replies `type: 5` with the ephemeral flag, then starts the upload in the background.
5. The attachment is downloaded (with a second size check), expanded in memory, stripped of a single wrapper folder if present, and required to have a root `index.html`. A lone `.html` upload becomes `index.html`.
6. The chosen deployer uploads the files via `fetch()` and returns a URL.
7. The original response is edited with the live link, or with a clear error message.

Everything is ephemeral by default. To post results publicly, remove `flags: EPHEMERAL` from `deferredResponse()` in `src/interactions.js`.

---

## Owner deployment commands

`/deploy-now` and `/deploy-hourly` are restricted to the Discord **server owner**, not the allowlist. The bot resolves the owner with `GET /guilds/{id}` using `DISCORD_BOT_TOKEN`; DMs and non-owners are denied.

- `/deploy-now provider:<link>` is mandatory to pick what to publish: `cloudflare`, `surge`, or `wasmer`. Each link accepts **one deployment per UTC day**; the counter lives in `SITE_STATE_PATH` (default `./.build/site-links-state.json`) and resets at 00:00 UTC. A deployment that fails hands its slot back.
  - Cloudflare reuses the saved asset manifest, so already-uploaded assets are not sent again. The compiled Functions bundle is attached as `_worker.bundle`, so `/api/*` routes keep working.
  - Surge and Wasmer mirror `SITE_SOURCE_URL`, then upload the mirrored files.
- `/deploy-hourly action:start` enables the hourly run, `action:stop` disables it, and `action:status` shows the next run and which links it will publish. Enabling it deploys **Cloudflare Pages + Surge + Wasmer** immediately. After that, each run starts a couple of minutes before the top of the hour — the head start is sized from the previous run's duration, so the published site is live **on** the hour rather than a few minutes late. **Wasmer** joins on every run by default (`WASMER_DEPLOY_HOURS='*'`); an explicit hour list still limits it, judged by the hour a run is aimed at. The three links are published in parallel, so a run takes about as long as the slowest one.

**These commands do not rebuild the GitHub repository.** Cloudflare publishes the build that produced the manifest; Surge and Wasmer publish the current `SITE_SOURCE_URL` (`https://abyss-cc.pages.dev`). After changing the site in the source repository, publish the new build and refresh the manifest:

```bash
npm run site:manifest -- /path/to/the/built/dist
# Rebuild the Pages Functions bundle when functions/ changes:
(cd /path/to/the/repo && npx wrangler pages functions build --outfile /path/to/disc-bot/data/abyss-cc-functions.bundle)
```

`/deploy-hourly` is the scheduler inside the bot, and it now survives the process: the schedule is armed at boot (`DEPLOY_HOURLY_ON_START`, default **on**), so a redeploy or a restart no longer leaves it off until someone runs `action:start`. The enabled flag and due time are also persisted in `SITE_HOURLY_STATE_PATH`, so a slot that came due while the process was down runs as a catch-up — at startup, and on the next incoming interaction for hosts that sleep between requests. `action:stop` pauses it for the current process; the boot default re-arms it after a restart. Every run — success or failure — posts its result to `DISCORD_CHANNEL_ID`. The relevant settings are `SITE_PROJECT_NAME`, `SITE_URL`, `SITE_BRANCH`, `SITE_MANIFEST_PATH`, `SITE_WORKER_BUNDLE_PATH`, `SITE_SOURCE_URL`, `SITE_SEED_PATHS_PATH`, `SITE_STATE_PATH`, `SITE_HOURLY_STATE_PATH`, `WASMER_DEPLOY_HOURS`, and `DEPLOY_HOURLY_ON_START` in `.env.example`.

---

## Hourly all-provider deployment (Render web service)

Scheduling lives in the bot process, which Render keeps running: `render.yaml` declares the `abyss-bot` web service and `npm run render:setup` creates or updates it through the Render API with `RENDER_API_KEY`. The service starts with the schedule armed and publishes every hour, starting a couple of minutes before the top of the hour.

Each run:

1. Snapshots the production build of `akilesh-him/abyss` published at **`https://abyss-cc.pages.dev`**, following HTML, CSS and JSON references plus the persisted seed list of every previously published path. References inside JS bundles are skipped by default (a full crawl of the site explodes into 13k+ requests); set `ABYSS_FOLLOW_JS_REFS=true` to crawl them anyway. The source repository is ~5 GB, so a full checkout every two hours is not practical. To deploy a build instead of the live snapshot, set `ABYSS_BUILD_DIR` to a checked-out `dist/` (`wrangler.jsonc` and `firebase.json` both publish `./dist`).
2. Publishes the complete snapshot to **Cloudflare Pages**, **Surge** and **Wasmer Edge** — all three, on every run. All five provider credentials are checked up front, so a missing one fails the run instead of quietly dropping a link.
3. Produces a fresh release even when the snapshot is unchanged: Cloudflare receives a new deployment with a unique commit message, Surge a full republish, and Wasmer a new `0.1.<timestamp>` package version. Cloudflare returns both its stable `pages.dev` URL and the deployment URL; Surge and Wasmer report their real stable domains because their APIs expose no per-deployment URL.
4. Posts the result to Discord — one message per run in `DISCORD_CHANNEL_ID`, listing each provider's real URL, the deployment URL, the Wasmer version and any error. Set `DISCORD_BOT_TOKEN` and `DISCORD_CHANNEL_ID`; when either is missing the run logs a warning instead of failing the deployment.
5. Reads `data/abyss-cc-manifest.json` and `data/abyss-cc-seed-paths.json` from the repository. The container filesystem is ephemeral, so the committed seed list is the durable one; the mirror still discovers new files through the HTML, CSS and JSON references from the entry page. Refresh the committed files with `npm run site:manifest -- <dist>` or `node scripts/sync-abyss.mjs` locally when the site gains paths the entry page does not link.

The web service builds from the branch named in `render.yaml` (`fix/abyss-source-deploy-every-2-hours` until this merges, then `main`). The snapshot is held in memory (~200 MB plus Surge's tar and the Wasmer package), so raise the instance with `RENDER_WEB_PLAN=standard` if the default `starter` plan cannot hold it. Restarting the service from the Render dashboard immediately re-runs a deployment, which is the manual equivalent of `/deploy-hourly action:start`.

The stable links are:

- Cloudflare: `https://abyss-cc.pages.dev`
- Surge: `https://abyss-cc.surge.sh`
- Wasmer: `https://abyss-cc.wasmer.app`

### Required Render environment variables

`npm run render:setup` reads these from `.env` and writes them to the web service (values are only sent to Render, never printed):

| Variable | Purpose |
| --- | --- |
| `DISCORD_APP_ID` | Discord application ID |
| `DISCORD_PUBLIC_KEY` | Verifies every interaction signature |
| `ALLOWED_USER_IDS` | Comma-separated users allowed to run `/deploy` |
| `CLOUDFLARE_API_TOKEN` | Pages: Edit permission |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| `SURGE_TOKEN` | Surge access token for `abyss-cc.surge.sh` |
| `WASMER_TOKEN` | Wasmer access token |
| `WASMER_OWNER` | `akilesh_him` |
| `DISCORD_BOT_TOKEN` | Bot token used to post the run result |
| `DISCORD_CHANNEL_ID` | Channel that receives one message per run |

`RENDER_API_KEY` is only needed to create or update the service; the service itself does not use it. Re-run `npm run render:setup` after changing a secret, and **Restart** the service in the Render dashboard for an immediate run.

---

## Security model

- **Deny by default.** No allowlist entries means no deployments. A listed user ID must match.
- **Signature verification on every request**, with a freshness window to limit replay.
- **Attachment limits.** Discord's declared size is checked before download, and the real byte count is checked after. Uncompressed ZIP content is capped at 40 MB and 1,000 files.
- **Archive hardening.** Absolute paths, `..` segments, symlinks and macOS metadata are skipped; files are never written to disk. Path lengths are bounded.
- **Slug sanitization.** `project_name` is lowercased, reduced to `[a-z0-9-]`, collapsed, trimmed and capped at 48 characters, satisfying all three providers.
- **No secret logging.** Provider tokens live in headers only; errors are truncated and never include credentials.
- **Daily link limit.** `/deploy-now` allows one manual deployment per link per UTC day; the counter is file-backed so a restart does not reset it.
- **Deployed sites are public.** Anyone on the allowlist can publish content under your provider account. Treat the allowlist as a publishing permission.

---

## Project layout

```
src/
  index.js                 HTTP server: POST /interactions, GET /healthz
  interactions.js          Signature check, allowlist, deferred response, follow-up
  config.js                Environment loading and validation
  register-commands.js     Slash-command registration (npm run register)
  site-deploy.js           Cloudflare deployment from the saved asset manifest
  site-links.js            Link orchestration, daily-eligible hourly plan, scheduler
  refresh-site-manifest.js Regenerates data/abyss-cc-manifest.json
  lib/
    owner.js               Cached guild-owner authorization
    daily-quota.js         File-backed per-link daily deployment limit
    site-mirror.js         In-memory source crawl used by Surge/Wasmer deploys
    build-dir.js           Reads a checked-out build (dist/) into memory
    deploy-all.js          Required all-provider planning + parallel publish
    deploy-report.js       Discord message for one scheduled deployment
    archive.js             In-memory ZIP/HTML extraction and safety limits
    discord.js             Attachment download and @original message edit
    errors.js              User-safe DeployError
    hash.js                Cloudflare BLAKE3 asset keys + MIME types
    http.js                Fetch timeouts and provider error parsing
    slug.js                project_name sanitization
    tar.js                 Minimal in-memory ustar + gzip writer for Surge
  deployers/
    cloudflare.js          Pages Direct Upload (manifest + BLAKE3 assets)
    surge.js               surge.surge.sh gzipped-tar deploys
    wasmer.js              @wasmer/sdk createPackage + publishPackage + deployApp
scripts/
  sync-abyss.mjs           Snapshot or build of Abyss → all three providers → Discord
test/
  build-dir.test.js        Build collection, index.html and symlink safety
  deploy-all.test.js       All three providers required; missing creds are errors
  commands.test.js         Discord commands; the retired /cmds group is gone
  render-service.test.js   Always-on web service, hourly boot schedule, secrets
  deploy-report.test.js    The Discord message lists every real URL
  hourly-notify.test.js    A scheduled run posts its result (and failures)
  hourly-plan.test.js      Wasmer publishes on every run
render.yaml                Render web service: always-on bot, hourly deployments
wasmer.toml                Wasmer package manifest (edgejs-quickjs)
app.yaml                   Wasmer Edge app configuration
data/abyss-cc-manifest.json  Saved Cloudflare Pages asset manifest
data/abyss-cc-seed-paths.json  Known source paths used to seed each mirror run
data/abyss-cc-functions.bundle  Optional compiled Pages Functions bundle for /deploy-now
.env.example               All configuration variables
```

---

## Provider limits worth knowing

| Provider | Returned URL | Notes |
| --- | --- | --- |
| Cloudflare Pages | `https://<slug>.pages.dev` | Project auto-created; asset keys use BLAKE3(base64 + extension). |
| Surge | `https://<slug>.surge.sh` | Global subdomain namespace; 30 deploys/15 min per domain, 60 per account. |
| Wasmer Edge | `https://<app>.wasmer.app` | One Wasmer app per site; requires the Wasmer SDK (see limitation above). |

Deployment messages can take from a few seconds to about a minute. Discord's interaction token is valid for 15 minutes; failures after that cannot be reported back to the message, but they are logged.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `401 invalid_request_signature` | `DISCORD_PUBLIC_KEY` is wrong, or a proxy changed the raw body. Send the exact bytes to `verifyKey`. |
| Discord says "application did not respond" | The endpoint must answer within 3 seconds. Check the URL, TLS certificate and that the process received the request. |
| `/deploy` is missing | Run `npm run register`, re-invite with the `applications.commands` scope, and wait for global propagation (or use `DISCORD_GUILD_ID`). |
| Cloudflare `403` / error `8000010` | Token lacks **Cloudflare Pages: Edit**, or `CLOUDFLARE_ACCOUNT_ID` is wrong. |
| Cloudflare deploy succeeds but assets 404 | The BLAKE3 dependency (`@noble/hashes`) must be installed; do not replace the asset hash with SHA-256. |
| Surge `403` | The `*.surge.sh` subdomain belongs to another account, or the token is invalid. |
| Wasmer "Could not determine the Wasmer account" | Set `WASMER_OWNER` to your Wasmer username. |
| Wasmer provider fails on Wasmer Edge | Nested WebAssembly is unavailable there; run the bot on a standard Node host. |
| `project_name` rejected by Discord | Use 1–48 characters; it is sanitized to `a-z0-9-` before reaching any provider. |
