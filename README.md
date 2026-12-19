# Post Scheduler

I schedule posts for a Facebook Page every morning, about ten at a time spread through the day. Facebook's own scheduling will not take anything less than 10 minutes ahead, and the free tier of the tool I used before capped the queue at 10 items. So I built my own. It keeps its own queue and runs a publisher every minute, so scheduling something 2 minutes ahead works fine and there is no cap.

This repo holds the Android app (`app/`, Kotlin and Jetpack Compose) and the backend (`backend/`, Node and Express) that owns the queue, the publisher and media storage. There is also a website in a separate repo, [`post-scheduler-web`](https://github.com/KarinaFromAespa/post-scheduler-web). Same backend, same behaviour, no build step.

It is in daily use. The backend is the source of truth for the queue, and the app keeps a local copy as well so the Today list still works offline.

## What it does

You can queue feed posts, reels and stories for a time, and the backend publishes them when the time comes. Several items can share one time slot, a post and a story at 9:00 for example, and each one carries its own status, so one failing does not take the others down with it. Scheduling 2 to 10 minutes ahead works because the backend's own 1-minute publisher does the publishing instead of Facebook's native scheduling.

Publish Now skips the queue and posts immediately. Pause holds everything in the queue without deleting it, and resume lets it run again. Drafts are their own state, and a draft keeps its planned time, so scheduling it later does not mean picking the time again.

Photos start uploading the moment you pick them, so saving a post never waits on an upload. A progress ring shows on the photo tile while it goes up. If you remove a picked photo, it is deleted from the server too, and uploads that never got attached to a post are cleaned up automatically.

Each connected Page has its own queue and drafts. Switching Pages switches the list. Insights shows one number, the approximate total earnings for the current month. No per-post data, no likes or comments. It costs two Graph API calls per load, which is the point.

Pages connect through Facebook Login. The Page token lives on the backend and is never returned by the API. It gets exchanged for a long-lived token that lasts 60 days.

Some things are missing on purpose: no queue cap, no Community tab, no recycle or repost, no home-screen widgets. I did not want them, so they are not there.

## How it is put together

```
Android app (Kotlin/Compose) ─┐
                               ├─ HTTPS ──► Caddy ──► Backend (Node, :25565)
Website (static SPA) ──────────┘   (DuckDNS)      1-min publisher
                                                      │
                                   ┌──────────────────┼──────────────────┐
                                   │ in-memory + JSON │ Oracle (primary) │
                                   │ (local backup)   │ Neon (DR backup) │
                                   └──────────────────┴──────────────────┘
                                   Media: local disk cache + Oracle bucket
                                          + Neon Object Storage
```

The backend is Node and Express. It works from an in-memory copy, writes a local JSON file as backup, and writes through to Oracle Autonomous DB as the primary store with Neon Postgres as a disaster-recovery copy. Media goes to local disk as a serving cache, plus Oracle Object Storage and Neon Object Storage. Every `/api/*` route sits behind an API key sent as `X-Api-Key`.

The app is Kotlin with Jetpack Compose. Room holds the local queue so it works offline, Retrofit talks to the backend, and Facebook Login goes through the Facebook SDK.

The website is plain HTML, CSS and JavaScript with no build step. It calls the backend through a Netlify Function that adds the API key on the server side, so the key never shows up in the browser.

HTTPS comes from Caddy on the VM. It terminates TLS with a Let's Encrypt certificate that renews itself, on a free DuckDNS subdomain, and reverse-proxies to the backend.

## Running it locally

You can run the whole thing on your own machine with no cloud accounts. The backend is happy with just a JSON file and local disk, and the app can point at it.

### Backend

```sh
cd backend
npm install
npm start
```

That starts it on `http://localhost:3000`. With no env vars set it uses a local JSON store (`data/planner.json`, gitignored) and a local `uploads/` folder. Publishing will fail with "Facebook Page token not configured" until you connect a Page. It never pretends a post went out. Set the env vars in [Configuration](#configuration) when you want a real Page, a database and object storage.

### Android app

You need Android Studio, or JDK 17 with Android SDK 35, and a device or emulator.

```sh
# Build a debug APK
./gradlew assembleDebug
# Install on the connected device
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The app talks to the backend URL in `gradle.properties` (`planner.backend.url`, which defaults to `https://postschedulerapp.duckdns.org`). For local work, point it at `http://<your-pc-ip>:3000` and set the same URL in the app's Settings. You also need a Facebook App ID and client token. See [Facebook setup](#facebook-setup).

### Website

No build step. Serve the folder, or drag it onto Netlify, and set the backend URL on the Connect tab. Leave it empty and it uses the Netlify Function instead. The [`post-scheduler-web`](https://github.com/KarinaFromAespa/post-scheduler-web) repo has its own README.

## Server setup

This is the setup I run in production. It is one way to do it. The [alternatives](#alternatives) section covers simpler options if you do not want all of this.

### What you need

| Piece | What I use | Cost |
|---|---|---|
| A server | Oracle Cloud Always Free VM (VM.Standard.E2.1.Micro, 1 OCPU / 1 GB) | Free |
| A domain | DuckDNS subdomain (`postschedulerapp.duckdns.org`) | Free |
| HTTPS | Caddy + Let's Encrypt (auto-renewed) | Free |
| Primary database | Oracle Autonomous Database (Always Free, OLTP) | Free |
| Primary media | Oracle Object Storage bucket (Always Free, 20 GB) | Free |
| DR backup | Neon Postgres + Neon Object Storage (free tier) | Free |
| Frontend hosting | Netlify (manual drag-and-drop deploy) | Free |

### 1. Create the VM and install the backend

```sh
# On the VM (Ubuntu 24.04)
sudo apt update && sudo apt install -y nodejs npm git ffmpeg libheif-examples libheif-plugin-libde265
git clone https://github.com/KarinaFromAespa/post-scheduler.git ~/post-scheduler
cd ~/post-scheduler/backend
npm install
```

### 2. Configure it

Create `backend/.env`. It is gitignored. Never commit it.

```env
# Required
API_KEY=<a long random string, e.g. openssl rand -hex 32>
PUBLIC_BASE_URL=https://<your-domain>
FB_APP_ID=<your Facebook App ID>
FB_APP_SECRET=<your Facebook App Secret>
# Optional: database and object storage (see Configuration)
ORACLE_DB_USER=ADMIN
ORACLE_DB_PASSWORD=<Autonomous DB ADMIN password>
ORACLE_DB_CONNECT_STRING=tcps://adb.<region>.oraclecloud.com:1521/<db>_tp.adb.oraclecloud.com
ORACLE_OBJECT_STORAGE_NAMESPACE=<namespace>
ORACLE_OBJECT_STORAGE_BUCKET=planner-media
ORACLE_OBJECT_STORAGE_REGION=<region>
NEON_POSTGRES_URL=postgres://<user>:<password>@<host>/<db>?sslmode=require
NEON_S3_ENDPOINT=https://<endpoint>
NEON_S3_ACCESS_KEY_ID=<key>
NEON_S3_SECRET_ACCESS_KEY=<secret>
NEON_S3_BUCKET=planner-media-dr
NEON_S3_REGION=<region>
```

### 3. Run it as a service

```sh
sudo tee /etc/systemd/system/facebook-planner-backend.service > /dev/null <<'EOF'
[Unit]
Description=Post Scheduler backend
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/post-scheduler/backend
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
EnvironmentFile=/home/ubuntu/post-scheduler/backend/.env

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now facebook-planner-backend
```

### 4. Put HTTPS in front of it

The backend listens on port 25565, or whatever port you pick. Caddy terminates TLS and reverse-proxies to it, so the backend never needs a certificate of its own.

```sh
# Install Caddy (official repo)
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

`/etc/caddy/Caddyfile`:

```
<your-domain> {
    reverse_proxy localhost:25565
}
```

```sh
sudo systemctl reload caddy
```

Caddy gets a Let's Encrypt certificate on its own the first time the domain answers on port 80, and renews it by itself after that. Open ports 80 and 443, plus 22 for SSH, in both the cloud firewall and the OS firewall. Once Caddy is in front, close the backend's direct port so the API is only reachable over HTTPS.

### 5. Point a domain at the VM

Any domain works. A free DuckDNS subdomain is the simplest:

1. Sign in at [duckdns.org](https://www.duckdns.org) and create a subdomain, for example `postschedulerapp`.
2. Set its IP to the VM's public IP.
3. Wait a minute, then check from the VM: `getent hosts <your-domain>.duckdns.org` should return the VM's IP.

### 6. Wire up the clients

For the Android app, set `planner.backend.url=https://<your-domain>` in `gradle.properties`, and put the API key in your machine-local `~/.gradle/gradle.properties` as `planner.api.key=<key>`. The key does not belong in the committed `gradle.properties`. Rebuild and install.

For the website, set the Netlify env var `PLANNER_API_KEY` to the same key. The Netlify Function adds it on the server side. The website repo's README covers the rest.

## Facebook setup

1. Create an app at [developers.facebook.com](https://developers.facebook.com). Use the "Manage everything on your Page" use case, which is Facebook Login for Business.
2. Add Facebook Login and put your website callback in the Valid OAuth Redirect URIs, for example `https://<your-site>/fb-callback.html`.
3. Set the Privacy Policy URL to your hosted policy. The website repo has one at `/privacy-policy.html`, reachable without logging in.
4. Note the App ID and App Secret. They go in the backend `.env` as `FB_APP_ID` and `FB_APP_SECRET`, and in the app's machine-local `gradle.properties` as `planner.facebook.app.id` and `planner.facebook.client.token`.
5. The app requests these permissions: `public_profile`, `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `business_management`, `read_insights`, `pages_read_user_content`. Without advanced access, only accounts with a role on the app can log in, meaning the owner and anyone added as a Tester in App Roles.
6. If your Pages sit inside a Business Portfolio, the person logging in has to pick the Pages in the asset picker (the "current pages / business integration only" option). That selection is what attaches the Pages.

## Configuration

Backend env vars, all in `backend/.env`:

| Variable | Required | What it does |
|---|---|---|
| `PORT` | No (default `3000`) | Port the backend listens on. |
| `API_KEY` | Yes (production) | Shared secret. Clients send it as `X-Api-Key`. When it is unset the API is open, which is fine on your own machine and never fine on a public server. |
| `PUBLIC_BASE_URL` | Yes | Public HTTPS address of the backend, for example `https://postschedulerapp.duckdns.org`. Media URLs are built from it, so changing it and restarting switches every post's URLs. |
| `FB_APP_ID` / `FB_APP_SECRET` | Yes (for login) | Used to exchange short-lived Page tokens for long-lived ones (60 days). |
| `FB_PAGE_ID` / `FB_PAGE_TOKEN` | No | Fallback Page for posts that have no `pageId`. Connecting Pages through the app or website is the better way. |
| `ORACLE_DB_USER` / `ORACLE_DB_PASSWORD` / `ORACLE_DB_CONNECT_STRING` | No | Oracle Autonomous DB, the primary queue store. Without these the queue lives in the local JSON file only. |
| `ORACLE_OBJECT_STORAGE_NAMESPACE` / `ORACLE_OBJECT_STORAGE_BUCKET` / `ORACLE_OBJECT_STORAGE_REGION` | No | Oracle Object Storage, the primary media store. Without these media lives on local disk only. |
| `NEON_POSTGRES_URL` | No | Neon Postgres, the DR copy of the queue. |
| `NEON_S3_ENDPOINT` / `NEON_S3_ACCESS_KEY_ID` / `NEON_S3_SECRET_ACCESS_KEY` / `NEON_S3_BUCKET` / `NEON_S3_REGION` | No | Neon Object Storage, the DR copy of the media. |

App `gradle.properties`. The committed file keeps placeholders, and the real values go in your machine-local `~/.gradle/gradle.properties`:

| Property | What it does |
|---|---|
| `planner.backend.url` | Backend base URL, for example `https://postschedulerapp.duckdns.org`. |
| `planner.api.key` | The backend API key, sent as `X-Api-Key` on every request. |
| `planner.facebook.app.id` | Facebook App ID. |
| `planner.facebook.client.token` | Facebook client token. |

## API reference

The base URL is the backend address. Every `/api/*` route needs the `X-Api-Key` header when `API_KEY` is set, and answers 401 without it. `/health`, `/` and `/uploads/*` are public.

| Method & path | What it does |
|---|---|
| `GET /health` | Health check: `{ok, queuePaused, facebookConfigured, counts}`. |
| `GET /api/queue` | Scheduled posts only. |
| `GET /api/drafts` | Drafts only. |
| `GET /api/posts` | Every post, all statuses, sorted by scheduled time. |
| `POST /api/posts` | Create a post. Body: `type`, `caption`, `scheduledAt` (ISO, null means draft), `status`, `publishNow`, `pageId`, `tempMediaIds` (files already uploaded to temp staging). Returns the post. |
| `PATCH /api/posts/:id` | Edit a scheduled post or draft (caption, time, type, status, pageId, `tempMediaIds`). It validates before changing anything, refuses published or publishing posts, and scheduling less than 2 minutes ahead is a 400. |
| `DELETE /api/posts/:id` | Delete a post and its media. |
| `POST /api/media/temp` | Upload a file to temp staging (multipart `file`). Returns `{id, filename, mimetype, url}`. Call this the moment a photo is picked, before the post exists. |
| `DELETE /api/media/temp/:id` | Remove a staged file from disk and both buckets. A missing id still returns `{ok:true}`. |
| `DELETE /api/posts/:id/media` | Delete a post's media files. |
| `POST /api/posts/:id/publish-now` | Publish immediately, skipping the queue. |
| `GET /api/queue/state` | `{paused}`. |
| `POST /api/queue/pause` / `POST /api/queue/resume` | Pause or resume the queue. |
| `GET /api/pages` | Connected Pages. Tokens are never exposed. |
| `POST /api/pages/connect` | Connect a Page: `{pageId, pageName, accessToken, pictureUrl}`. The token is exchanged for a long-lived one when `FB_APP_ID` and `FB_APP_SECRET` are set. |
| `DELETE /api/pages/:id` | Disconnect a Page. This revokes its token at Facebook, deletes the Page, and moves its scheduled posts to Drafts with their times kept. |
| `GET /api/insights?pageId=` | Total approximate earnings for the current month: `{monetized, monetizationCriteria, totalEarningsUsd}`. Two Graph API calls. |

## How the pieces work

Every 60 seconds the publisher looks for `scheduled` posts whose `scheduledAt` has arrived, unless the queue is paused. A post counts as published only when Facebook returns a post id. Without one it is marked failed and its media is kept so you can retry. Media is deleted only after a confirmed publish.

When you pick a photo it uploads to temp staging (`POST /api/media/temp`) right away. Saving the post sends the temp ids (`tempMediaIds`) and the backend claims those files into the post, so saving never waits on an upload. Removing a picked photo calls `DELETE /api/media/temp/:id`. A file that sits in staging for more than 2 hours without being claimed gets reclaimed by an hourly sweep, along with any unreferenced file in the uploads folder.

The in-memory store is the working copy. Every change writes the local JSON file right away and queues a serialized background write to Oracle first, then Neon. The JSON file is the local backup. On startup the backend loads JSON, then Oracle, then Neon, takes the first non-empty one, and syncs the whole state back to both databases.

Page access tokens are stored on the backend, in memory, JSON, Oracle and Neon, and no API endpoint ever returns them. The app never keeps a Page token on the phone. The website keeps the user token in `sessionStorage`, so closing the tab clears it. Disconnecting a Page revokes its token at Facebook before deleting it.

Insights makes exactly two Graph API calls, `content_monetization_earnings` and `monetization_approximate_earnings` for the current calendar month, and returns only the total. Per-post earnings and engagement numbers were taken out on purpose to keep the rate-limit cost near zero.

## Alternatives

You do not need Oracle, Neon, Caddy or DuckDNS. Each piece can be swapped without touching the API the clients use.

| Piece | What I use | Simpler alternative | Other options |
|---|---|---|---|
| Server | Oracle Always Free VM | Any VPS, or your own PC running `npm start` with the port exposed | Railway, Render, Fly.io, a Raspberry Pi |
| Database | Oracle Autonomous DB + Neon (DR) | Just the local JSON file (`data/planner.json`), no env vars needed. Fine for one user | Postgres, MySQL, SQLite, Supabase, Turso |
| Media storage | Oracle Object Storage + Neon S3 | Local disk (`uploads/`) only | S3, Cloudflare R2, Backblaze B2, any S3-compatible store |
| HTTPS / reverse proxy | Caddy + DuckDNS | Nothing for local use, or `ngrok` / Cloudflare Tunnel for a quick public URL | nginx + certbot, Traefik |
| Frontend hosting | Netlify (manual deploy) | Serve the `post-scheduler-web` folder from any static host, or from the backend itself | Vercel, GitHub Pages, Cloudflare Pages |
| Facebook app | Facebook Login for Business | There is no alternative here. Publishing as a Page means using Facebook's API | |

To run with no cloud services at all: clone this repo, `cd backend && npm install && npm start`, point the app at `http://<your-ip>:3000`, and connect a Page. The queue lives in `data/planner.json` and media in `uploads/`. Back up those two and you lose nothing.

## Commands

```sh
# Backend
cd backend
npm install          # install dependencies
npm start            # run on :3000 (or $PORT)
node --check server.js   # syntax check a file

# Android app (from the repo root)
./gradlew assembleDebug        # build debug APK
./gradlew assembleRelease      # release APK (needs a signing config)
adb install -r app/build/outputs/apk/debug/app-debug.apk

# Check the live backend
curl https://<your-domain>/health
```

## Contributing

Contributions are welcome. A few ground rules keep the project reviewable. Keep changes small and focused, with no unnecessary abstractions and no new dependencies without a reason. Only keep comments that are necessary. If the code says it, do not comment it. No secrets in the repo: API keys, tokens and passwords live in `.env` and machine-local `gradle.properties` only. Test on a real device or the live site before opening a PR for anything user-facing, and keep it to one concern per PR with a clear description of what changed and how you verified it.

## License

MIT. See `LICENSE`.
