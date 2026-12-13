<p align="center">
  <img src="docs/banner.svg" alt="Kioku (記憶): self-hosted file sharing with verified, resumable uploads" width="100%">
</p>

Kioku is a self-hosted file sharing server. It is a single Rust binary (axum, tokio, SQLite) that embeds its own web interface: a dependency-free vanilla JavaScript single-page app plus a small WebAssembly BLAKE3 hasher. Users upload files and whole folders through the browser in chunks that are hashed on both ends, can resume interrupted uploads, and share files or folders through links with optional password, expiry and download limit; ShareX and scripts upload with personal tokens and get a link back. Administrators approve accounts, set quotas and limits, and decide where files are stored: on local disk, in Cloudflare R2, or in any S3-compatible object store.

The name is Japanese: 記憶 (*kioku*) means "memory". In the upload view, uploads appear as neurons that light up once a file is stored and verified.

## Features

- **One binary, one data directory.** SQLite database (WAL mode) and locally stored files live under one directory. No Node tooling, no CDN, no external services required.
- **Chunked, resumable uploads** of files and folders (drag and drop or file picker), with pause, resume, retry and cancel. Interrupted uploads continue where they stopped.
- **End-to-end integrity checks.** Every chunk is hashed in the browser (BLAKE3 and MD5 in WASM Web Workers), and the whole file gets a `sha256sum`-compatible SHA-256. On local disk the server re-hashes each chunk before storing it, compares a root hash on completion and re-reads the stored file in the background; on R2/S3 the bucket verifies every part's MD5 and Kioku checks the parts' and the object's MD5-based ETags before accepting the file.
- **Direct-to-bucket uploads.** With R2/S3, browsers upload chunks straight to the bucket through presigned, checksum-bound part URLs, so file data does not pass through the server; if the bucket's CORS rule blocks this, uploads fall back to going through the server.
- **Pluggable storage, managed in the UI.** Admin → Storage adds Cloudflare R2, S3-compatible buckets or extra local directories at runtime, tests the connection, and picks the default backend for new uploads. R2/S3 backends can let the bucket deliver downloads directly through short-lived signed links. Storage credentials are encrypted at rest with a master key that is not kept in the database.
- **Accounts with admin approval**, roles (admin / user), per-user quotas, account disabling, password resets.
- **Share links** for files and folders: optional password, expiry, download limit (file shares), folder browsing and ZIP download for recipients, no account needed.
- **ShareX and upload tokens**: personal tokens for ShareX, `curl` and scripts, a downloadable `.sxcu` config, one-request uploads that return a direct file link (`/r/<code>.<ext>`) or a share page link plus a deletion link.
- **Link previews and Discord embeds**: share pages carry Open Graph tags rendered on the server, so Discord and other apps show a card with name, size and owner, the image or a video player; every user can customize their cards with templates, color and author.
- **Previews**: images, video and audio in the browser (with Range support); text and source code with server-side syntax highlighting.
- **Installable web app (PWA)**: install it on desktop or mobile, open the app shell offline, and send files from other apps with "Share → Kioku" (Chromium on Android and desktop).
- **Docker / Podman ready**: distroless image running as non-root, read-only root filesystem, built-in health check command.

## Contents

- [Quick start](#quick-start)
  - [Docker Compose](#docker-compose)
  - [From source](#from-source)
- [First steps](#first-steps)
- [Accounts and roles](#accounts-and-roles)
- [Configuration](#configuration)
  - [Server options](#server-options)
  - [Master key](#master-key)
  - [Admin settings](#admin-settings)
- [Storage backends](#storage-backends)
  - [Backend types](#backend-types)
  - [Cloudflare R2](#cloudflare-r2)
  - [S3-compatible storage](#s3-compatible-storage)
  - [Direct downloads](#direct-downloads)
  - [Direct uploads and CORS](#direct-uploads-and-cors)
  - [Extra local directory](#extra-local-directory)
- [Uploads and integrity](#uploads-and-integrity)
- [Share links](#share-links)
- [ShareX and upload tokens](#sharex-and-upload-tokens)
- [Link previews and Discord embeds](#link-previews-and-discord-embeds)
- [Install as an app (PWA)](#install-as-an-app-pwa)
- [Security model](#security-model)
- [Deployment](#deployment)
  - [Reverse proxy](#reverse-proxy)
  - [Deploying behind a Cloudflare Tunnel](#deploying-behind-a-cloudflare-tunnel)
  - [Data directory and backups](#data-directory-and-backups)
  - [Health check](#health-check)
  - [Upgrading](#upgrading)
- [Architecture](#architecture)
  - [Adding a storage backend type](#adding-a-storage-backend-type)
- [HTTP API](#http-api)
- [Development](#development)
- [Limitations](#limitations)

## Quick start

### Docker Compose

The repository contains a `Dockerfile` and a `compose.yaml`. The image builds the WASM hasher and the server from source (linux/amd64 and linux/arm64) and runs on `gcr.io/distroless/cc-debian12:nonroot` as uid 65532.

```bash
cp .env.example .env        # optional; every value has a default
docker compose up -d --build
```

Podman works the same way:

```bash
podman compose up -d --build
```

On first start, with an empty database, Kioku creates an admin account. Unless `KIOKU_ADMIN_PASSWORD` is set, its random password is printed once in the log:

```bash
docker compose logs kioku | grep -i password
```

Open <http://localhost:8080> and sign in as `admin` (or the name set in `KIOKU_ADMIN_USER`). The host port comes from `KIOKU_PORT` (default `8080`); it may include an address, e.g. `127.0.0.1:8080` when a reverse proxy runs on the same host.

What the compose file sets up:

- Named volume `kioku-data` mounted at `/data` (database, master key file, locally stored files). To bind-mount a host directory instead, it must be writable by uid 65532: `sudo chown -R 65532:65532 ./data` (rootless Podman: `./data:/data:U`).
- `KIOKU_BIND=0.0.0.0:8080` and `KIOKU_DATA_DIR=/data` are pinned and override values from `.env`.
- `read_only: true` root filesystem with a `tmpfs` at `/tmp`, `cap_drop: ALL`, `no-new-privileges`.
- A health check running `kioku healthcheck`, and `SIGTERM` with a 30 s grace period for draining connections.

### From source

Prerequisites:

- Rust 1.94 or newer (the `Dockerfile` notes that sqlx 0.9 needs it); the crate uses edition 2024.
- A C toolchain for the bundled C dependencies (aws-lc-sys, SQLite, mimalloc). The Linux image installs `cmake`, `clang` and `libclang-dev` on top of the standard Rust image for this.
- The WASM target is only needed if you rebuild the browser hasher; a prebuilt `web/assets/wasm/hasher.wasm` is checked in (see [Development](#development)).

```bash
cargo build --release
./target/release/kioku
```

On Windows the binary is `target\release\kioku.exe`.

The server listens on `0.0.0.0:8080` and stores everything in `./data` relative to the working directory. It reads an optional `.env` from the working directory (template: `.env.example`). On the first start with no users it creates the admin account `admin` and logs the generated password at `WARN` level:

```text
created admin account `admin` with generated password: …  (change it after logging in)
```

Set `KIOKU_ADMIN_PASSWORD` (8–256 characters) beforehand to choose the password instead. Both settings are only used while the database has no users at all.

```bash
./target/release/kioku --help      # all flags and their environment variables
./target/release/kioku --version
```

## First steps

1. **Sign in** at `/login` with the bootstrap admin, then change the password under **Account** (changing it signs out your other sessions).
2. **Approve registrations.** By default visitors can register at `/register`, and new accounts stay *pending* until an admin approves them under **Admin → Users** (filter by *Pending*, then **Approve**). The same menu enables/disables accounts, switches roles, sets per-user quotas, resets passwords and deletes users. Registration and approval can be switched off in **Admin → Settings**.
3. **Upload.** In **Files**, use **Upload files**, **Upload folder**, or drop files and folders onto the file list. Folder structure is recreated on the server. The upload panel shows progress per file and per folder, and offers pause, resume, retry and cancel. A file shows the status *verifying* until the server has re-checked the stored copy, then *verified*.
4. **Organize.** Create folders, rename, move (to another folder or the root), delete, search by name, switch between list and grid view, sort by name, size, modified date or status. Folders can be downloaded as ZIP.
5. **Share.** **Share…** on a file or folder creates a link `/s/<code>` with an optional expiry (1 day, 7 days, 30 days, never, or custom), password, and download limit (files only). For file shares without a password, **Copy direct link** copies the raw link `/r/<code>.<ext>`. **Shares** lists your links and lets you revoke them.
6. **Preview.** **Preview** opens images, video, audio and text/code files in a dialog. **Details** shows the size, the SHA-256 checksum, the BLAKE3 root hash and how the file was verified, and offers **Verify again** (local storage) or **Deep verify** (files verified by bucket checksums), see [Uploads and integrity](#uploads-and-integrity).
7. **Storage (optional).** Under **Admin → Storage**, add R2, S3-compatible or extra local backends and choose the default for new uploads. See [Storage backends](#storage-backends).
8. **ShareX (optional).** Under **Account → ShareX & upload tokens**, create an upload token and download the ShareX config. See [ShareX and upload tokens](#sharex-and-upload-tokens).

## Accounts and roles

| | Visitor | User | Admin |
|---|---|---|---|
| Open share links (`/s/<token>`, raw links `/r/<token>`), unlock with password, download, preview, ZIP | yes | yes | yes |
| Register at `/register` (when *Allow registration* is on) | yes | – | – |
| Browse, upload, organize, download and share **own** files and folders | – | yes | yes |
| Create and revoke **own** upload tokens; upload through `POST /api/sharex/upload` | – | yes | yes |
| See, download, preview, verify and delete **any** user's files (Admin → All files) | – | – | yes |
| List and revoke **any** share (Admin → All shares) | – | – | yes |
| Manage users: approve, enable/disable, role, quota, password reset, delete | – | – | yes |
| Manage storage backends and server settings, view the dashboard | – | – | yes |

Account states: `pending` (registered, cannot sign in yet), `active`, `disabled` (cannot sign in; existing sessions are revoked; upload tokens and share links of the user stop working). Usernames are 3–32 characters of `[A-Za-z0-9_.-]` (case-insensitive unique); passwords are 8–256 characters.

Guards: admins cannot change their own role or status or delete themselves, and no change may leave the server without an active admin (`409 last_admin`). Deleting a user removes all of their files, folders, unfinished uploads, shares and upload tokens, including the stored data.

Quotas count finished files plus the full size of uploads in progress (space is reserved when an upload starts). `0` means unlimited.

## Configuration

Configuration comes from three places:

1. **Server options**: command-line flags or environment variables, read at startup.
2. **Admin settings**: stored in the database, edited in **Admin → Settings**, applied immediately.
3. **Storage backends**: stored in the database, managed in **Admin → Storage** (see [Storage backends](#storage-backends)).

### Server options

Precedence: command-line flag, then environment variable, then `.env` in the working directory (variables already set in the environment are not overridden by `.env`), then the default.

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `--bind` | `KIOKU_BIND` | `0.0.0.0:8080` | Listen address (`ip:port`). Pinned to `0.0.0.0:8080` under compose. |
| `--data-dir` | `KIOKU_DATA_DIR` | `./data` | Directory for the SQLite database, the default master key file and the files of the built-in local backend. Created if missing. Pinned to `/data` under compose. |
| `--secure-cookies` | `KIOKU_SECURE_COOKIES` | `false` | Add the `Secure` attribute to cookies. Enable when users reach Kioku over HTTPS. Accepts boolean words such as `true`/`false`, `1`/`0`, `yes`/`no`. |
| `--trusted-proxy-hops` | `KIOKU_TRUSTED_PROXY_HOPS` | `0` | Number of trusted reverse proxies in front (0–255). `0` ignores `X-Forwarded-For` and `X-Forwarded-Host`. See [Reverse proxy](#reverse-proxy). |
| `--admin-user` | `KIOKU_ADMIN_USER` | `admin` | Username of the bootstrap admin, created only when the database has no users. 3–32 characters of `[A-Za-z0-9_.-]`. |
| `--admin-password` | `KIOKU_ADMIN_PASSWORD` | random | Password of the bootstrap admin (8–256 characters). Empty or unset: a random 20-character password is generated and logged once. In `.env`, wrap values containing `$` or `#` in single quotes. |
| – | `KIOKU_MASTER_KEY` | unset | Master key as 64 hex characters (32 bytes). Environment only. Takes precedence over the key file. See [Master key](#master-key). |
| `--master-key-file` | `KIOKU_MASTER_KEY_FILE` | `<data-dir>/master.key` | File holding the master key (64 hex characters). Created with a random key if it does not exist. |
| – | `RUST_LOG` | `info` | Log filter in `tracing` EnvFilter syntax, e.g. `debug` or `kioku=debug,tower_http=info`. |
| – | `KIOKU_PORT` | `8080` | **compose only**: host port (optionally `address:port`) published for the container. |

Subcommand:

| Command | Meaning |
|---|---|
| `kioku healthcheck` | Sends `GET /api/health` to the server on this host (the configured bind port; `127.0.0.1` when bound to all interfaces). Exit code 0 when it answers `200` within 3 s, otherwise 1. Touches neither the database, the data directory nor the master key. |

### Master key

Storage backend credentials (for example the R2/S3 secret access key) must be presented to the provider, so they cannot be hashed like passwords. Kioku encrypts them with a **master key that is never stored in the database**:

- Source, first match wins: `KIOKU_MASTER_KEY` (64 hex characters; an invalid value is a startup error), otherwise the key file from `--master-key-file` / `KIOKU_MASTER_KEY_FILE` (default `<data-dir>/master.key`).
- If the key file does not exist, Kioku creates it with 32 random bytes (hex, trailing newline), with mode `0600` on Unix, and logs where it was written.
- Every secret field of a storage backend is stored as `enc:v1:…`: XChaCha20-Poly1305 with a random nonce, under a subkey derived from the master key with BLAKE3 (`derive_key`), with the backend id and field name bound as associated data, so a value cannot be copied to another backend or field. Non-secret fields (bucket, endpoint, …) are stored in plain JSON.
- The key used to sign share-unlock cookies is also derived from the master key.

Generate a key yourself, for example to keep it out of the data directory and its backups:

```bash
openssl rand -hex 32
```

**If the master key is lost or changed:** the server still starts. Backends whose credentials can no longer be decrypted show the status *error* with the message "stored credentials cannot be decrypted (master key changed?) — re-enter them"; editing the backend in **Admin → Storage** and entering the credentials again repairs it. Files, users and shares are not affected. Visitors who had unlocked a password-protected share have to enter the password again, because existing unlock cookies no longer match.

With the default settings under Docker, the key file is created inside the `/data` volume, i.e. it ends up in every backup of that volume. Set `KIOKU_MASTER_KEY` or point `KIOKU_MASTER_KEY_FILE` at a mounted secret to keep the key separate from the database.

### Admin settings

Stored in the `settings` table and edited in **Admin → Settings** (`GET`/`PUT /api/admin/settings`). Changes apply immediately without a restart.

| Setting (API key) | UI label | Default | Valid range / meaning |
|---|---|---|---|
| `site_name` | Site name | `Kioku` | 1–64 printable characters. Shown in the header, page titles and on public share pages; also the name of the installed app (see [Install as an app (PWA)](#install-as-an-app-pwa)). |
| `public_base_url` | Public URL (optional) | empty | Empty, or an `http(s)://host[:port]` URL without path, query or user info (a trailing slash is removed). Used as the base of the links returned to ShareX and API clients; when empty, the base is derived from the request (see [Links in the response](#links-in-the-response)). |
| `registration_enabled` | Allow registration | on | Visitors can create an account at `/register`. |
| `require_approval` | Require approval | on | New accounts start as `pending` until an admin approves them. |
| `public_shares_enabled` | Public share links | on | Off: creating shares fails (`403 shares_disabled`) and every existing link answers 404 until re-enabled. |
| `default_quota_bytes` | Default quota (GiB) | 50 GiB | Quota for users without a custom quota. `0` = unlimited. |
| `max_file_size_bytes` | Maximum file size (GiB) | unlimited (`0`) | Largest single file. Independent of this, the chunk scheme caps files at 625 GiB (see [Uploads and integrity](#uploads-and-integrity)). |
| `chunk_size_bytes` | Upload chunk size (MiB) | 8 MiB | 5–64 MiB, multiple of 1 MiB. Applies to new uploads. Keep it below your reverse proxy's request body limit. |
| `upload_ttl_hours` | Abandoned upload expiry (hours) | 48 | 1–8760. Unfinished uploads without progress for this long are deleted (checked every 10 minutes). |
| `session_ttl_hours` | Session lifetime (days) | 720 h (30 days) | 1–87600 hours; the UI edits it in days. Applies to new sign-ins; a session is not extended by activity. |
| `max_share_days` | Maximum share lifetime (days) | unlimited (`0`) | 0–36500. When set, share links must expire within this many days, and links created without an expiry get the maximum. |
| `stream_raw_links` | Keep direct links on this site | off | Off: raw links `/r/…` redirect to a presigned bucket URL like other downloads (on bucket backends with direct downloads on), so the browser's address bar shows that URL. On: Kioku streams them itself, so the address stays `/r/<code>.<ext>`, at the cost of server bandwidth. |

## Storage backends

A **backend type** (kind) is implemented in Rust: `local`, `r2` and `s3` ship today. A **backend** is a configured instance of a kind, stored in the `storage_backends` table and managed at runtime in **Admin → Storage**:

- **Built-in backend** "Local disk" (id `local`) stores files in `<data-dir>/uploads` and `<data-dir>/blobs`. It always exists, cannot be deleted, and only its name can be changed.
- **Add storage** shows a card per kind, then a form generated from the kind's field list (text, password-style secret, number, toggle, select), with required markers, placeholders, help texts and defaults. Values are validated on the server; unknown fields are rejected.
- **Test connection** works both in the form (unsaved values) and on saved backends. It runs the same calls a real upload uses with a 4 KiB object under a random id: start upload, store a chunk, finish, read back whole and as a byte range, compare, delete. For R2/S3 it sends the part with its MD5, lists it (size and `ETag`), checks the object's size and `ETag`, and checks the bucket's CORS rule for [direct uploads](#direct-uploads-and-cors). It reports the failing step with its error, or the total latency; a provider whose `ETag`s are not MD5s passes with a warning, because its uploads are then verified by reading them back once. The whole test is limited to 20 s (10 s more for the CORS check).
- **Set as default** chooses the backend for **new** uploads. Only an enabled backend whose status is *ok* can be the default; the default cannot be disabled or deleted.
- **Files stay on the backend they were uploaded to.** Every file and upload records its backend id and is always read from there. Changing the default only affects new uploads. Nothing is ever moved between backends.
- **Edit** changes the name, the connection settings or the enabled state; the live backend is rebuilt and swapped. Secret fields are never sent back to the browser: leave them empty to keep the stored value. Changing the connection settings of a backend that already holds files is allowed (e.g. key rotation), but the server does not copy data, so the new settings must reach the same objects.
- **Disable** makes the backend's files unavailable (`503 storage_unavailable`) until it is enabled again.
- **Delete** is only possible when no file and no upload in progress references the backend (`409 backend_in_use`, with the counts).
- A backend whose configuration cannot be built at startup (unreachable directory, undecryptable credentials, …) is shown with status *error* and the reason; it does not prevent the server from starting.
- Each backend panel shows usage: number of files, total bytes, uploads in progress.

### Backend types

| Kind | Label in the UI | Fields (key: meaning) |
|---|---|---|
| `local` | Local directory | `path` (required): absolute path on the server; created if missing. Uploads and finished files live in its `uploads/` and `blobs/` subdirectories, which must be on the same volume. |
| `r2` | Cloudflare R2 | `account_id` (required), `bucket` (required), `access_key_id` (required), `secret_access_key` (secret, required), `jurisdiction` (`default` \| `eu` \| `fedramp`, default `default`), `prefix` (optional), `direct_uploads` (default on), `direct_downloads` (default on), `direct_link_ttl` (seconds, default `300`, 60–86400) |
| `s3` | S3-compatible | `endpoint` (required, `http://` or `https://` URL without the bucket), `region` (default `us-east-1`), `bucket` (required), `access_key_id` (required), `secret_access_key` (secret, required), `prefix` (optional), `path_style` (default on), `direct_uploads` (default on), `direct_downloads` (default on), `direct_link_ttl` (seconds, default `300`, 60–86400) |

Object keys in R2/S3 buckets are `<prefix><file id>`. Uploads use the multipart API with one part per chunk; parts can arrive out of order and concurrently, and the multipart session survives server restarts. Unfinished multipart uploads are aborted when an upload is cancelled or purged as abandoned.

### Cloudflare R2

What the form asks for, and where the values come from (as stated by the form's help texts):

| Field | Where to find it |
|---|---|
| Account ID | Shown in the Cloudflare dashboard under R2 → Overview. Letters and digits only. |
| Bucket | Name of an **existing** bucket; Kioku does not create buckets. |
| Access key ID | From an R2 API token with *Object Read & Write* permission for the bucket. |
| Secret access key | Shown once when the R2 API token is created. Stored encrypted (see [Master key](#master-key)). |
| Jurisdiction | Must match the jurisdiction the bucket was created in (Default, European Union, FedRAMP). |
| Key prefix | Optional, e.g. `kioku/` to share a bucket with other data. |

Steps:

1. In the Cloudflare dashboard, create the bucket and an R2 API token with Object Read & Write permission for it; note the access key ID and the secret access key.
2. In Kioku open **Admin → Storage → Add storage → Cloudflare R2**, give the backend a name, fill in the fields above.
3. Click **Test connection**. On success, **Add storage**, then **Set as default** if new uploads should go to R2.

Kioku derives the endpoint itself: `https://<account_id>.r2.cloudflarestorage.com`, or `https://<account_id>.<jurisdiction>.r2.cloudflarestorage.com` for `eu` and `fedramp`, with region `auto` and path-style requests.

### S3-compatible storage

The `s3` kind targets Amazon S3 or any S3-compatible service (the UI names MinIO, Backblaze B2, Wasabi and Garage as examples).

| Field | Notes |
|---|---|
| Endpoint URL | Base URL of the S3 API without the bucket name, e.g. `https://s3.us-east-1.amazonaws.com`. `http://` is allowed for servers on a private network. |
| Region | Used to sign requests. Default `us-east-1`. |
| Bucket | Name of an existing bucket. |
| Access key ID / Secret access key | Credentials with read, write and delete access to the bucket. The secret is stored encrypted. |
| Key prefix | Optional. |
| Path-style requests | On (default): the bucket is addressed as `<endpoint>/<bucket>` (MinIO and most self-hosted servers). Off: virtual-hosted style, `<bucket>.<endpoint host>`. |

Kioku deletes objects with single-object `DELETE` requests, so the service does not need to support bulk `DeleteObjects`.

### Direct downloads

R2 and S3-compatible backends have two more fields:

| Field (key) | Default | Meaning |
|---|---|---|
| Direct downloads (`direct_downloads`) | on | Let the bucket deliver downloads directly (signed, short-lived links) instead of streaming them through this server. |
| Direct link lifetime (seconds) (`direct_link_ttl`) | `300` | How long a signed download link stays valid: 60 to 86400 seconds. |

With direct downloads on, Kioku checks access, share validity and download limits as usual, counts the download, and then answers with `302 Found` (`Cache-Control: no-store`) to a presigned `GET` URL of the bucket instead of streaming the bytes itself. This applies to:

- downloads by owners and admins, including the inline image/video/audio previews (`/api/files/{id}/download`);
- downloads and image/video/audio previews through share links without a download limit (`/api/public/shares/{token}/files/{file_id}/download`);
- raw links `/r/<code>.<ext>` (the address bar then shows the presigned bucket URL), unless *Keep direct links on this site* (`stream_raw_links`) is on.

The URL is signed locally (AWS SigV4 query signature, no request to the bucket) and carries signed `response-content-type` (the file's MIME type) and `response-content-disposition` overrides (`inline` for image/video/audio views, otherwise `attachment`, with the RFC 5987-encoded file name), so the bucket answers with the right headers although objects are stored without metadata. The bucket itself stays private.

Still streamed through Kioku: ZIP downloads, text/code previews, the at-rest verification, downloads through shares with a download limit, files on local backends or on backends with direct downloads off, and answers Kioku gives itself (`304 Not Modified` for a matching `If-None-Match`, `416` for an unsatisfiable range).

Things to know:

- A signed link that was handed out stays valid until it expires (default 5 minutes, at most 24 hours), even if the share is revoked or expires, or the account is disabled in the meantime. Deleting the file removes the object, which ends its links as well.
- Clients fetch from the bucket endpoint itself: `https://<account_id>.r2.cloudflarestorage.com` (or the jurisdiction variant) for R2, the configured endpoint for S3. Turn direct downloads off for an S3 endpoint that only the server can reach, e.g. an `http://` address on a private network.
- The app's Content-Security-Policy lists the origins of these buckets in `img-src` and `media-src` (and `connect-src`, used by [direct uploads](#direct-uploads-and-cors)), so previews can load from them. The web interface only follows the redirects with plain links and `<img>`/`<video>`/`<audio>` elements, so downloads need no CORS configuration on the bucket.
- **Test connection** does not exercise direct links, since they are signed without contacting the bucket.
- Download traffic of these files no longer passes through Kioku or the reverse proxy in front of it.

### Direct uploads and CORS

R2 and S3-compatible backends have one more field:

| Field (key) | Default | Meaning |
|---|---|---|
| Let browsers upload straight to the bucket (`direct_uploads`) | on | Needs a CORS rule on the bucket; Test connection checks it and Apply CORS rule can set it. |

With it on, the browser sends each chunk directly to the bucket with a presigned `UploadPart` URL instead of through Kioku (see [Uploads and integrity](#uploads-and-integrity)). Off, or when the browser is blocked, chunks are relayed through the server as with local storage. Either way the bucket checks every part against its signed `Content-MD5`.

A browser on Kioku's page may only send these requests to the bucket's origin if the bucket's CORS configuration allows it: the page's origin, the `PUT` method, the request headers `content-type` and `content-md5`, and `ETag` as an exposed response header (the browser has to read each part's `ETag`). The bucket origin is also added to the app's `connect-src`.

- **CORS check.** **Test connection** sends the bucket a CORS preflight for a part upload, from the public origin (the **Public URL** setting, or the address of the request), and shows the result: *CORS allows direct browser uploads*, *CORS rule missing* (with the reason: origin, method or headers not allowed), or *CORS could not be checked*. The preflight cannot see whether `ETag` is exposed; the browser fallback below covers that. In the API this is the `cors` (`ok` \| `missing` \| `unknown` \| `not_applicable`) and `cors_detail` fields of the test result.
- **Apply CORS rule.** The backend panel's **Apply CORS rule** button (`POST /api/admin/storage/backends/{id}/cors`) reads the bucket's CORS configuration, adds a rule for the public origin unless an existing rule already allows uploads from it, and writes the configuration back with every existing rule kept. If the credentials may not change the bucket's CORS configuration, the panel shows the error and the rule as JSON to paste into *Cloudflare dashboard → R2 → bucket → Settings → CORS policy*. An R2 API token with *Object Read & Write* permission usually cannot change CORS settings, so pasting the rule in the dashboard is the common route for R2.
- **Browser fallback.** If the first direct `PUT` to a bucket origin fails at the network level (the browser blocked it), or a successful `PUT` comes back without a readable `ETag`, the browser sends that chunk and all further chunks for that bucket origin through the server for the rest of the page session, and shows one notice per origin: "Direct uploads to the bucket are blocked (CORS) — uploading through the server. An admin can fix this under Storage." Relayed uploads work, but cost server traffic and are subject to the reverse proxy's body limit.

The rule Kioku adds, with the public origin filled in (the Cloudflare dashboard's CORS policy is a JSON list of such rules):

```json
{
  "AllowedOrigins": ["https://files.example.com"],
  "AllowedMethods": ["PUT", "GET", "HEAD"],
  "AllowedHeaders": ["content-type", "content-md5"],
  "ExposeHeaders": ["ETag"],
  "MaxAgeSeconds": 3600
}
```

### Extra local directory

The `local` kind stores files in another directory on the server, for example a second disk or a mounted network share. The path must be absolute; `uploads/` and `blobs/` are created below it and must be on the same filesystem, because finished uploads are renamed from one to the other.

Under Docker the directory has to be mounted into the container and be writable by uid 65532; enter the **container** path in the form. For example, in `compose.yaml`:

```yaml
    volumes:
      - kioku-data:/data
      - /mnt/disk2/kioku:/srv/kioku-disk2
```

```bash
sudo chown -R 65532:65532 /mnt/disk2/kioku
```

Then add a *Local directory* backend with the path `/srv/kioku-disk2`.

## Uploads and integrity

Every upload is split into fixed-size chunks. The uploader hashes each chunk; the hashes are tied together by a root hash; and before a file counts as `verified`, either Kioku re-reads it (local storage) or the bucket's MD5 checks vouch for it (R2/S3). Uploads through the ShareX endpoint are chunked and hashed by the server instead; see [Upload endpoint](#upload-endpoint).

| | Local disk | R2 / S3-compatible |
|---|---|---|
| Chunk transport | Browser → Kioku → disk | Browser → bucket with presigned part URLs ([direct uploads](#direct-uploads-and-cors)); through Kioku when direct uploads are off, blocked by CORS, or for ShareX |
| In transit | Kioku checks length and BLAKE3 before storing | The bucket accepts a part only with the signed length and `Content-MD5` (`400 BadDigest` otherwise); relayed parts are also checked by Kioku first |
| Completion | Root hash compared | Root hash compared, parts listed and checked, object `ETag` compared with the part MD5s |
| After completion | Background read-back, then `verified` or `corrupt` | `verified` immediately, no read-back |
| Whole-file SHA-256 | Computed by the read-back (must equal the uploader's, if sent) | Computed by the uploader's browser (by the server for ShareX) |
| On demand | **Verify again**: another read-back | **Deep verify**: one full read-back from the bucket |

### Chunks and hashes

- **Chunk size.** On `POST /api/uploads` the server picks the chunk size: the *Upload chunk size* setting (default 8 MiB), doubled until the file needs at most 10,000 chunks (the S3/R2 multipart part limit). If that would exceed 64 MiB the upload is refused (`413 file_too_large`), which caps a single file at 10,000 × 64 MiB = 625 GiB. Every chunk has exactly the chunk size except the last; a zero-byte file has no chunks.
- **Chunk hashes.** For each chunk the browser computes BLAKE3 and MD5 in one pass, in a pool of 2–4 Web Workers running the WASM hasher from `crates/hasher`. BLAKE3 feeds the root hash; MD5 is what the bucket verifies (R2 answers `501 NotImplemented` to SHA-256 part checksums, but verifies `Content-MD5` and uses the part's MD5 as its `ETag`).
- **Root hash.** BLAKE3 over the concatenation of the raw 32-byte chunk digests in index order (BLAKE3 of empty input for zero chunks). On `POST /api/uploads/{id}/complete` the server derives it from the chunk hashes it recorded and compares it with the browser's (`422 root_hash_mismatch`); missing chunks give `409 incomplete_upload`. If the name is already taken in the target folder, the file is stored as `name (1).ext`, `name (2).ext`, …
- **Whole-file SHA-256.** While the chunks upload, a separate worker streams the whole file once through a streaming SHA-256 and sends the result with `complete` (`sha256`). It is the `sha256sum`-compatible checksum shown in the file details and on share pages.
- **Resume.** The browser remembers the upload id for each file (by target folder, relative path, size and modification time) in `localStorage` for 7 days. When the same file is added again, for example after a reload or a network failure, it asks the server which chunks it already holds (`GET /api/uploads/{id}` → `received`) and sends only the missing ones; chunks already on the server are only hashed locally, because the root hash needs every digest, and the whole-file SHA-256 is computed again. The server keeps an unfinished upload until it has made no progress for *Abandoned upload expiry* hours (default 48). Failed requests are retried with exponential backoff.

### Local storage: relay and read-back

- **In transit.** The browser sends each chunk to `PUT /api/uploads/{id}/chunks/{index}` with its BLAKE3 in `X-Chunk-Hash` (and its MD5 in `X-Chunk-Md5`). The server buffers the chunk in memory, checks its length (`400 invalid_chunk`) and its BLAKE3 hash (`422 chunk_hash_mismatch`) **before anything reaches storage**. Memory for buffered chunks is bounded to 512 MiB across all uploads; a request that cannot get memory within 60 s gets `503 server_busy`. Each user may have 8 chunk requests in flight (more get `429`, which the client retries), and a chunk body that stalls for 30 s is dropped (`408 chunk_timeout`).
- **At rest.** After completion the file has status `verifying`, and a background pass reads the stored file back, recomputes the chunk hashes, the root hash and the whole-file SHA-256, and compares them with the recorded root hash and the SHA-256 the uploader sent. The file becomes `verified` (verification method `read_back`) or `corrupt`. Two passes run at a time; new uploads go first, and re-checks requested with **Verify again** or **Deep verify** use at most one of the two, so they never hold up uploads. A pass that fails with an error (for example an unreachable disk) is retried after 5 s, 30 s and 120 s; after that the file stays `verifying` and is picked up again by **Verify again** or at the next start, when files still `verifying` are re-queued.

### R2 and S3: direct to the bucket

- **Direct parts.** When the upload reports `direct: true`, the browser asks `POST /api/uploads/{id}/chunks/{index}/presign` with the chunk's BLAKE3 and MD5. Kioku records both and returns a presigned `UploadPart` URL, valid for one hour, whose signature covers `Content-Length` and `Content-MD5`: the bucket accepts exactly that many bytes with exactly that MD5. The browser `PUT`s the chunk there with the returned header (`Content-MD5`), reads the part's `ETag` from the answer and reports it with `POST …/chunks/{index}/commit`; only then does the chunk count as received. A part the bucket rejects for its content (`400 BadDigest`) is re-read, re-hashed and sent again; an expired or refused signature is presigned again. Presigning is limited to 64 requests per second per user.
- **Relayed parts.** Chunks sent through Kioku (direct uploads off, the CORS fallback, ShareX) are checked as on local storage; Kioku computes the part's MD5 (and rejects the chunk if it differs from `X-Chunk-Md5`) and sends the part to the bucket with a signed `Content-MD5`, which the bucket verifies again. If the bucket answers with an MD5-shaped `ETag` that differs from that MD5, the chunk request fails and the client retries it. One upload may mix direct and relayed parts.
- **Completion.** `complete` must carry the whole-file `sha256` (`400 missing_sha256`; `400 invalid_sha256` when it is not 64 hex characters). After the root-hash check Kioku lists the parts in the bucket (`ListParts`): every part must be present, have exactly the expected size and carry the `ETag` that was committed. Parts that fail are marked as not received and the request answers `409 incomplete_upload` with their number, so the browser sends them again. A repeated `complete` after the bucket already assembled the object (the first one was cut off before the file was recorded) skips the listing. Then it completes the multipart upload and reads the object's size and `ETag` (`HeadObject`):
  - a size different from the upload's: the object is deleted, the upload is dropped and the request fails with `422 checksum_mismatch`;
  - every part's `ETag` equal to its recorded MD5, and the object's `ETag` equal to `md5(concatenated raw part MD5s)-N` with `N` the number of parts (for a zero-byte file, a single plain upload: the MD5 of empty input): the file is `verified` right away (verification method `bucket_checksum`, `sha256` as sent by the uploader) and is never read back automatically;
  - part `ETag`s that are not MD5s (some S3 providers use other `ETag`s, e.g. with SSE-KMS encryption), an object `ETag` in an unexpected format, or object metadata that cannot be read: the upload is not rejected, but Kioku falls back to the background read-back described above.
- **Deep verify.** For files verified by bucket checksums, the file details say "Verified by the bucket's checksums on upload", the SHA-256 is marked "(computed by the uploader)", and the action is called **Deep verify**. After a confirmation, `POST /api/files/{id}/verify` downloads the whole object once from the bucket to the server and recomputes the BLAKE3 root hash and the SHA-256; both must match, otherwise the file becomes `corrupt`. On success it reads "Verified by re-reading the stored file" (`read_back`). While the pass runs the file is `verifying`, so share links answer `409 file_not_verified` until it finishes; if the server restarts in between, the file returns to `verified`. A `corrupt` file loses its verification method, so verifying it again always runs the full read-back, also across a restart.

### Status

Owners and admins cannot download a `corrupt` file (`409 file_corrupt`) and folder ZIPs skip it. Share links serve only `verified` files. The browser polls `GET /api/files/{id}` until a `verifying` file is `verified` or `corrupt`.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant W as Hash workers (WASM)
    participant S as Kioku server
    participant St as Storage (disk or bucket)
    B->>S: POST /api/uploads (path, size)
    S->>St: begin_upload
    S-->>B: 201 upload id, chunk_size, received, direct, bucket_checksums
    Note over B,W: a worker streams the whole file into SHA-256 meanwhile
    loop every chunk not received yet
        B->>W: chunk bytes
        W-->>B: BLAKE3 and MD5
        alt direct upload to R2 or S3
            B->>S: POST /api/uploads/{id}/chunks/{index}/presign (blake3, md5)
            S-->>B: presigned UploadPart URL and Content-MD5 header
            B->>St: PUT part with signed length and Content-MD5
            St-->>B: 200 and ETag after checking the MD5
            B->>S: POST /api/uploads/{id}/chunks/{index}/commit (etag)
        else relay through Kioku
            B->>S: PUT /api/uploads/{id}/chunks/{index} + X-Chunk-Hash
            S->>S: check length and BLAKE3, compute part MD5 for buckets
            S->>St: put_chunk with Content-MD5
            S-->>B: 204 No Content
        end
    end
    B->>S: POST /api/uploads/{id}/complete (root_hash, sha256)
    S->>S: derive root hash from recorded chunk hashes and compare
    alt R2 or S3
        S->>St: ListParts, check sizes and ETags
        S->>St: CompleteMultipartUpload
        S->>St: HeadObject, compare size and ETag with the part MD5s
        S-->>B: 200 file, status verified
    else local disk
        S->>St: finish_upload
        S-->>B: 200 file, status verifying
        S->>St: background read-back with BLAKE3 and SHA-256
        B->>S: GET /api/files/{id} until verified or corrupt
    end
```

## Share links

- A share points to exactly one file or one folder of the owner. The link is `/s/<code>` with a random 10-character code from `[0-9A-Za-z]` (about 59.5 bits, case-sensitive). Links created before short codes carry 32 hex characters and keep working. It works without an account.
- **Raw links** `/r/<code>.<ext>` (the extension of the file name, left out when it is not short and alphanumeric; it is cosmetic) serve the file of a **file** share directly, e.g. for embedding or for ShareX. `/r/<code>` without extension and the older form `/r/<token>/<file name>` work too. The share dialog and the share list offer them as **Copy direct link** for file shares without a password. They follow the same validity and counting rules as share downloads; a password-protected share redirects to its page `/s/<code>`, a folder share answers 404, and a file that is not verified yet answers `409 file_not_verified`. Images, video and audio are sent inline, everything else as a download. Crawlers get exactly the same answers as browsers.
- **`HEAD` requests** to raw links and share downloads return the headers of the proxied response (content type, length, disposition, `Accept-Ranges`) without a body. They never count as a download and are never redirected to a bucket.
- **Password** (optional, up to 256 characters): stored as an Argon2id hash. A correct password sets an `HttpOnly` unlock cookie `kioku_share_<share id>` for 24 hours, a BLAKE3 keyed MAC over the share id and its password hash. Unlock attempts are rate-limited per share and client IP. Until a share is unlocked, its page and the public API show neither the file or folder name nor the owner.
- **Expiry** (optional): bounded by *Maximum share lifetime* when that setting is non-zero.
- **Download limit** (optional, file shares only): every request to a limited share counts and is served as a whole file (no byte ranges), and previews are disabled, so the limit cannot be bypassed with partial requests. The count is incremented atomically and given back if the response cannot be produced.
- **Folder shares** let recipients browse the subtree, preview and download single files, and download the folder or a subfolder as ZIP. Each file download and each ZIP download counts against the share's download counter; range requests that start after the first byte (resumed downloads, media seeking) do not.
- A share answers 404 when it is unknown, expired, used up, when its owner is no longer active, or while public shares are disabled.
- Only `verified` files are served through shares; ZIPs of shared folders contain only verified files.

## ShareX and upload tokens

Personal upload tokens let [ShareX](https://getsharex.com/), `curl`, scripts and other tools upload one file per request and get a link back. A token can do nothing else: it authenticates only `POST /api/sharex/upload`, not the rest of the API or the web interface.

### Upload tokens

Tokens are managed by each user under **Account → ShareX & upload tokens** (`/api/auth/tokens`).

| Option | Values | Meaning |
|---|---|---|
| Name | 1–64 characters | Label in the token list. |
| Target folder | one of your folders, or the default | Where uploads land. Default: the folder `ShareX` in your root, created on first use. If the chosen folder is deleted later, uploads go to the default again. |
| Link type | Direct file link (media only) (`raw`) or Share page (custom embed) (`page`) | Which link the response returns as `url`, i.e. what ShareX copies after an upload. Both are always returned as `raw_url` and `page_url`. See [Direct links and share pages](#direct-links-and-share-pages) for how they unfurl. |
| Link expiry | Never, or after N days (1–36500) | Expiry of the share link created for each upload. When *Maximum share lifetime* is set, it caps this value and also applies when the token says never. |

- The secret has the form `kioku_` followed by 40 hex characters. It is shown **once**, right after creation; the database stores only its BLAKE3 hash.
- Each user can hold up to 20 tokens (`409 too_many_tokens`).
- The list shows each token's folder, link type, link expiry, creation date and last use (updated at most once a minute).
- **Revoke** deletes the token immediately. Links it already created keep working.

### Setting up ShareX

1. In Kioku, open **Account → ShareX & upload tokens → New token**, choose name, target folder, link type and link expiry, and click **Create token**.
2. Copy the secret if you need it elsewhere, then click **Download ShareX config**. The browser saves `<site name>.sxcu`; it contains the secret, so treat it like a password.
3. Double-click the downloaded file, or in ShareX open **Destinations → Custom uploader settings → Import**.
4. Make it the active destination: the config registers itself as image, text and file uploader; select it in ShareX's custom uploader settings, and choose the custom uploader under **Destinations** for images, text and files.

The generated config (the secret and addresses are filled in):

```json
{
  "Version": "17.0.0",
  "Name": "<site name>",
  "DestinationType": "ImageUploader, TextUploader, FileUploader",
  "RequestMethod": "POST",
  "RequestURL": "https://files.example.com/api/sharex/upload",
  "Headers": { "Authorization": "Bearer kioku_<40 hex characters>" },
  "Body": "MultipartFormData",
  "FileFormName": "file",
  "URL": "{json:url}",
  "DeletionURL": "{json:deletion_url}",
  "ErrorMessage": "{json:error.message}"
}
```

`RequestURL` is built from the address of the browser tab in which the token was created. If you manage Kioku through an internal address, create the token through the public one, or edit `RequestURL` in the file.

### Upload endpoint

`POST /api/sharex/upload` with `Authorization: Bearer kioku_…` and a `multipart/form-data` body. The part named `file` is the upload; if no part has that name, the first part with a file name is used, and other parts are ignored. The token dialog shows a ready-made command:

```bash
curl -H "Authorization: Bearer kioku_<40 hex characters>" -F "file=@shot.png" https://files.example.com/api/sharex/upload
```

Response `201 Created` (abridged; `file` is the complete File object, as in the rest of the API):

```json
{
  "url": "https://files.example.com/r/<share token>/shot.png",
  "raw_url": "https://files.example.com/r/<share token>/shot.png",
  "page_url": "https://files.example.com/s/<share token>",
  "deletion_url": "https://files.example.com/api/sharex/delete/<deletion token>",
  "file": { "id": "<file id>", "name": "shot.png", "status": "verified", "sha256": "<hex>" }
}
```

What happens on the server:

- **Storage and integrity.** The client sends no hashes, so the server cuts the incoming stream into chunks of the *Upload chunk size* (with a `Content-Length` the size is chosen as for browser uploads), BLAKE3-hashes each chunk (on R2/S3 also its MD5), computes the whole-file SHA-256 while streaming, and stores the chunks on the default backend under the same memory budget as browser uploads, without buffering the whole file. Completion works like a browser upload: on local storage the file is `verifying` until the read-back; on R2/S3 the parts and the object checksum are checked and the file is `verified` right away. The in-transit comparison with a client-side hash does not exist for this endpoint; use HTTPS.
- **Limits.** *Maximum file size* and the user's quota are checked up front from `Content-Length` (when present) and again as bytes arrive; a file may have at most 10,000 chunks. Each upload occupies one of the user's 8 concurrent upload slots.
- **Name and folder.** The file name is the last path component of the part's file name, with control characters removed and shortened to 255 characters (keeping an extension of up to 16 characters); without a usable name it becomes `upload-<file id>`. Names already taken in the target folder get the usual ` (1)` suffix. The MIME type is derived from the name.
- **Link.** The server creates a share without password and without download limit, with the token's link expiry. Public shares must be enabled. If the share cannot be created, the uploaded file is deleted again.
- **Verification wait.** The response waits up to 20 s for the at-rest verification; `file.status` tells whether it finished. Until a file is `verified`, its links answer `409 file_not_verified`.

Errors use the normal JSON shape `{"error":{"code":"…","message":"…"}}`; the ShareX config shows `error.message`.

| Status | Code | Cause |
|---|---|---|
| 400 | `invalid_multipart` | The body is not valid `multipart/form-data` (some multipart failures use another 4xx status with the same code). |
| 400 | `missing_file` | No file part in the request. |
| 401 | `unauthorized` | Missing, malformed, unknown or revoked token, or the account is not active. |
| 403 | `shares_disabled` | *Public share links* is off. |
| 403 | `bad_origin` | The request carries an `Origin` header of another site (browser JavaScript from elsewhere). |
| 408 | `chunk_timeout` | No data arrived for 30 s. |
| 413 | `file_too_large` | Over *Maximum file size*, or more than 10,000 chunks. |
| 413 | `quota_exceeded` | Not enough quota left. |
| 429 | `too_many_requests` | All 8 upload slots of the user are busy. |
| 503 | `server_busy`, `storage_unavailable` | No chunk memory available within 60 s; the default backend is unavailable. |

### Links in the response

All links in the response start with the **Public URL** setting (`public_base_url`). When it is empty, the base is derived from the request: the scheme from `X-Forwarded-Proto` when `KIOKU_TRUSTED_PROXY_HOPS` > 0, otherwise `https` if `KIOKU_SECURE_COOKIES=true`, else `http`; the host from `X-Forwarded-Host` (with trusted proxies) or `Host`. Set the Public URL when the server cannot see its public address.

- `raw_url`: the raw link `/r/<share token>/<file name>` (see [Share links](#share-links)).
- `page_url`: the share page `/s/<share token>`.
- `deletion_url`: `/api/sharex/delete/<deletion token>`. Opening it shows a confirmation page with the file name, its size and a **Delete** button; confirming deletes the file (stored data included) together with its share. It works without signing in, so anyone holding the URL can delete the file. The deletion token is 48 hex characters and stored only as a BLAKE3 hash; the link stops working once the share is revoked or the file is deleted. The pages are self-contained HTML with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'`, `Cache-Control: no-store` and `noindex`.

## Link previews and Discord embeds

When a Kioku link is pasted into Discord, or any other app that unfurls links, that app fetches the URL once and builds a card from what the server returns. Kioku writes Open Graph and Twitter `<meta>` tags into the HTML of its pages on the server, so nothing depends on scripts. The Discord side is described in Discord's [link preview documentation](https://docs.discord.com/developers/link-previews/overview): one `GET` per link, no scripts run, at most 5 redirects, at most 50 MB within 10 s for the whole fetch including images and video, video only over HTTPS and only together with a preview image, and previews cached for about 30 minutes. Discord's [Embed Debugger](https://discord.com/developers/embeds) shows how it reads a given URL.

### What each link shows

| Link | Preview |
|---|---|
| Direct link `/r/<code>.<ext>` to an image | The image itself (the file is sent inline with its own content type); no text. |
| Direct link to a video or audio file | The app's inline player for the file (Discord: video needs HTTPS). |
| Direct link to any other file | No card: the file is sent as a download (`Content-Disposition: attachment`). |
| Share page `/s/<token>` of a PNG, GIF, JPEG, WebP or AVIF image | Card with the owner's [custom embed](#custom-embeds) text and the image large below it, or the image alone when *Show images and videos without the text card* is on. |
| Share page of an MP4, WebM or QuickTime video | Inline video player for the raw link with a static poster as preview frame (see [Videos](#videos)). Discord shows no description in this layout, so Kioku appends the rendered description to the provider line above the title (`<site name> · <description>`). With *Show images and videos without the text card* on: the player alone, without provider line or title. |
| Share page of any other file (audio, other formats, files not verified yet) | Text card with the custom embed text and the Kioku icon as a small thumbnail. |
| Share page of a folder | Text card, by default `Folder · <n> files · <size> · shared by <owner>` (verified files in the subtree), with the icon. |
| Password-protected share | `/s/…`: "Protected share" and "Enter the password to open this share.", default color, no file or owner name, no media. `/r/…` redirects to that page. |
| Share with a download limit | `/s/…`: text card only, never media, so crawlers do not use up downloads. A direct link `/r/…` to such a share still serves the file, and every crawler `GET` of it counts as one download. |
| Expired, used-up, revoked or unknown share, disabled owner, or public shares switched off | `/s/…`: the site name and "This link is no longer available.", no image. `/r/…`: 404, no preview. |
| Any other page (`/`, `/files`, `/login`, …) | Site name, "Self-hosted file sharing with verified, resumable uploads." and the Kioku icon. |

Every page also gets `og:site_name`, `og:url` and a final `theme-color` tag, which Discord uses as the accent color of the card (browsers keep using the theme colors for light and dark mode that come before it). Titles are cut to 70 bytes, descriptions to 350 bytes and the provider name to 256 characters, Discord's limits. The tags never depend on cookies, so a crawler sees the same card as anyone else; only `/s/<token>` costs one database lookup, and building the card never counts as a download. When the crawler then fetches the image or video (a raw link, whether pasted directly or referenced by a share page), that `GET` counts as a download like any other; `HEAD` requests do not. Because the HTML now differs by page and settings, its `ETag` is computed from the final HTML.

### Custom embeds

Each user sets up their cards under **Account → Link embeds**. The settings apply to all of that user's share page links (`/s/…`); a user without saved settings gets the defaults.

| Field | Default | Notes |
|---|---|---|
| Site name | `{site}` | Provider line above the title. If it renders empty, the *Site name* setting is used. |
| Author | empty | Author line above the title; empty means none. Discord shows authors only through oEmbed, so when the author renders non-empty the page links `/api/oembed?token=<token>`, which returns it. |
| Title | `{name}` | Linked title; left out when it renders empty. |
| Description | `{size} · {type} · shared by {owner}` | May contain line breaks; left out when it renders empty. For folder shares the unchanged default renders as `Folder · {files} files · {size} · shared by {owner}`. |
| Color | `#889ef6` | Accent bar of the card, `#RRGGBB`. Native color picker plus a hex field. |
| Show images and videos without the text card | off | Image and video shares only: no site name, title, description or author is sent, so the card is the picture alone (`twitter:card` `photo`) or the video player alone. Other files and folders keep their text card. |

Site name, author and title are single lines of up to 256 characters, the description up to 1024 characters; otherwise saving fails with `400 invalid_embed`. Discord still shows at most the first 70 bytes of the title and 350 bytes of the description.

Placeholders are replaced literally. Unknown `{…}` stay as typed, and inserted values are not scanned again.

| Placeholder | File share | Folder share |
|---|---|---|
| `{name}` | File name | Folder name |
| `{size}` | Size in binary units, e.g. `1.4 MiB` | Total size of the verified files in the subtree |
| `{bytes}` | Exact size in bytes | Total bytes |
| `{type}` | Kind, e.g. `PNG image`, `MP4 video`, `Text file`, `File` | `Folder` |
| `{mime}` | MIME type | `inode/directory` |
| `{ext}` | Extension without the dot, lowercase | empty |
| `{files}` | `1` | Number of verified files in the subtree |
| `{owner}` | Username of the share owner | same |
| `{date}` / `{time}` | Upload date `YYYY-MM-DD` / time `HH:MM` (UTC) | Folder creation date / time |
| `{expires}` | Link expiry date `YYYY-MM-DD`, or `never` | same |
| `{sha256}` | SHA-256 checksum, empty until the file is verified | empty |
| `{site}` | The *Site name* setting | same |

The card shows the placeholders as chips; clicking one inserts it at the cursor of the focused field. A **live preview** styled like a Discord embed updates as you type: the server renders the unsaved values against a built-in sample (`screenshot.png`, 1.4 MiB PNG image). **Save embed** stores the settings, and **Reset to defaults** deletes them after a confirmation.

### Direct links and share pages

A direct link `/r/…` returns the file itself, not an HTML page, so it cannot carry a title, description, color or author: the app shows the media alone, or nothing for other file types. To get a card with text, link to the share page `/s/…`. Its card embeds the image or video through the raw link, so image and video previews still work. For ShareX, create the upload token with the link type **Share page (custom embed)**: ShareX then copies the share page link for every upload. **Direct file link (media only)** copies the raw link.

### Videos

Kioku does not generate thumbnails or video frames. Discord only renders a video together with a preview image, so share pages of videos use a static 1280×720 poster (`/assets/img/og/video-poster.png`) as `og:image`, and Discord measures the video file itself.

### Requirements

- **Publicly reachable.** The unfurler fetches the link from its own servers; instances that are only reachable on a LAN or through `localhost` get no previews.
- **HTTPS for video.** Discord plays embedded video only over HTTPS. With direct downloads on, the video is fetched from the bucket URL, which must use HTTPS too: R2 always does, an `http://` S3 endpoint does not.
- **Correct absolute URLs.** `og:url`, `og:image`, `og:video` and the oEmbed link are absolute URLs built like the links returned to ShareX: from the **Public URL** setting, otherwise from the request (`X-Forwarded-Proto` / `X-Forwarded-Host` with trusted proxy hops, see [Links in the response](#links-in-the-response)). Behind a reverse proxy, set one of them, or the card points crawlers at an internal or plain-HTTP address.
- **Within Discord's limits.** Media that is too large or too slow to fetch within 50 MB and 10 s may not embed.
- **Caching.** Discord caches a card for about 30 minutes, so changed embed settings show up after that. To check a change right away, share the link with a query string such as `?v=2`, which Kioku ignores.

### With R2/S3 direct downloads

The `og:image` and `og:video` URLs are raw links. On backends with [direct downloads](#direct-downloads) on, Discord's `GET` of a raw link gets one `302` redirect to a presigned bucket URL, well within its limit of 5 redirects, and then fetches the media from the bucket. `HEAD` requests are answered by Kioku itself and are never redirected.

## Install as an app (PWA)

Kioku is a Progressive Web App: browsers that support it can install it like a native app with its own window and icon. Everything here is feature-detected; where a feature is missing (no service worker, no install support, private mode), the web interface works as usual.

**Requirement: a secure context.** Service workers and installation only work over HTTPS, or on `http://localhost` / `http://127.0.0.1`. Opened over plain HTTP on a LAN address, Kioku does not register its service worker and cannot be installed.

- **Manifest.** `GET /manifest.webmanifest` is generated by the server (`application/manifest+json`, `Cache-Control: no-cache`): `name` is the *Site name* setting and `short_name` its first 12 characters; the app starts at `/files` with scope `/`, opens as a standalone window, and has PNG icons (192 and 512 px, plus a 512 px maskable icon in `web/assets/img/icons/`) and the SVG favicon, plus the shortcuts *Files* and *Shares*. `index.html` links the manifest and an `apple-touch-icon` for iOS home-screen icons.
- **Install button.** When the browser offers installation and Kioku is not already running as an installed app, the user menu shows **Install app**. Browsers without an install prompt use their own menu instead (e.g. *Add to Home Screen* on iOS).
- **Service worker** (`GET /sw.js`, served from the root path with `Service-Worker-Allowed: /` so its scope is the whole site). It caches the **app shell only**: page navigations, `/assets/*`, the manifest and `/api/preview/theme.css` are fetched network-first, successful responses are stored in the cache `kioku-shell-v1`, and the cache answers only when the network fails. All other requests pass through untouched: every other `/api/*` call, raw links `/r/*`, downloads, Range requests and anything that is not a `GET`. **API data and file contents are never cached.** Old caches are deleted when a new service worker activates.
- **Offline.** Without a connection the app shell still opens (navigations fall back to the cached `index.html`), and a banner says "You're offline — changes will resume when the connection is back". It is driven by the browser's online/offline events and by API calls that fail at the network level; lists and actions that need the server show their error states until the connection returns.
- **Share target.** The manifest registers Kioku as a target of the system share sheet ("Share → Kioku") for files, text and links. This works with Chromium-based browsers on Android and desktop once the app is installed; iOS does not support web share targets. The share arrives as `POST /share-target` (multipart). The service worker stores each shared file in the cache `kioku-share-target`; shared text, links and titles without files become one `shared-<date-time>.txt` file. It then redirects to `/files?shared=1`, where the Files view (after sign-in, if needed) takes the files out of that cache, queues them as normal uploads into your root folder (chunked, hashed and verified like any other upload) and shows "N shared items added to uploads". If no service worker is active, the server answers `POST /share-target` with `303 See Other` to `/files` and the shared content is not uploaded.
- **App badge.** While uploads are running, the number of busy uploads is shown on the app icon (where the platform supports app badges) and cleared when they finish.
- **Native share.** The share dialog and the Shares list offer **Share…** next to the copy buttons when the browser supports the Web Share API; it opens the system share sheet with the link.

Behind a reverse proxy, `/manifest.webmanifest`, `/sw.js` and `/share-target` must reach Kioku at the root path like every other route; Kioku uses absolute paths (`/assets/…`, `/api/…`) and cannot be served under a sub-path.

## Security model

- **Passwords.** Argon2id (argon2 crate defaults) for account and share passwords, computed off the async threads with the number of concurrent hashes bounded by the CPU count. Logins for unknown usernames verify against a dummy hash so timing does not reveal whether an account exists.
- **Sessions.** Cookie `kioku_session` with a random 256-bit token (`HttpOnly`, `SameSite=Lax`, `Path=/`, plus `Secure` with `KIOKU_SECURE_COOKIES=true`). The database stores only the BLAKE3 hash of the token. Sessions expire after *Session lifetime* (fixed at sign-in); expired sessions are purged hourly. Changing your password revokes your other sessions; an admin disabling an account or resetting its password revokes all of its sessions.
- **Upload tokens.** `kioku_` + 160 random bits, shown once and stored as a BLAKE3 hash. They authenticate only `POST /api/sharex/upload`; every other endpoint ignores them. A token is checked against its owner's account on each request, so tokens of disabled accounts are rejected; password changes and resets do not touch tokens. Users revoke their own tokens in **Account**; deleting a user deletes them. Admins have no view of other users' tokens: to cut a user off, disable the account. ShareX deletion links (48 hex characters, stored hashed) delete their file without sign-in and should be kept private.
- **Approval flow.** Registration never creates a session. With *Require approval* on, new accounts are `pending` and cannot sign in (`403 account_pending`) until an admin approves them. Only `active` accounts are authenticated on each request, so disabling an account takes effect immediately.
- **Cross-site requests.** Besides `SameSite=Lax`, every state-changing `/api/` request whose `Origin` header does not match the request host is rejected with `403 bad_origin`. `Origin: null` is accepted only together with `Sec-Fetch-Site: same-origin`. Requests without an `Origin` header, such as those from ShareX or `curl`, pass this check.
- **Rate limits** (in memory, keyed by client IP; IPv6 addresses grouped by /64):

  | Action | Key | Burst | Refill |
  |---|---|---|---|
  | Login | IP | 30 | 1 every 10 s |
  | Login | IP + username | 10 | 1 every 30 s |
  | Registration | IP | 10 | 1 every 30 s |
  | Share unlock | share token + IP | 10 | 1 every 30 s |
  | Chunk uploads and ShareX uploads | user | 8 concurrent requests | – |
  | Presigning direct upload parts | user | 64 | 64 per second |

- **Secrets at rest.** Storage credentials are encrypted with the master key (see [Master key](#master-key)) and are never returned by the API: the admin API reports only which secret fields are set. Back up and protect the master key separately from the database.
- **Link previews.** The card of a share page shows anyone who has the link (people and crawlers) the rendered embed text, by default the file or folder name, size and owner's username; the share page itself shows that to visitors anyway. Password-protected shares expose no file names, owner names or media in their previews or on the locked share page, and download-limited shares expose no media. The tags never depend on cookies, and all values are HTML-escaped. `GET /api/oembed` is public and answers only for valid shares without a password whose author line is non-empty.
- **User content isolation.** Downloads served by Kioku carry `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'` and `X-Content-Type-Options: nosniff`, and are sent as `Content-Disposition: attachment` unless an inline view of an image, video or audio file was requested. An uploaded HTML or SVG file therefore cannot run script in the application's origin. Downloads redirected to a bucket ([Direct downloads](#direct-downloads)) are served from the bucket's own origin, with the content type and disposition fixed by the signed URL (inline only for image, video and audio). MIME types are derived from the file name on the server, never taken from the client. Text previews are HTML-escaped and syntax-highlighted on the server.
- **Application headers.** The app, its assets and the service worker are served with `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; manifest-src 'self'; frame-ancestors 'none'`, where `connect-src`, `img-src` and `media-src` additionally list the origins of R2/S3 backends with direct uploads or direct downloads on. Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` (the ShareX deletion confirmation page uses `same-origin`) and `X-Frame-Options: DENY`. The frontend builds the DOM through text nodes and loads scripts, styles and data only from its own origin; images and media may come from those buckets, and upload parts go to them. `POST /share-target` lies outside `/api/`, needs no sign-in and ignores its body; only the service worker reads shared content, inside the browser.
- **Direct uploads.** A presigned part URL lets its holder write exactly one part of one upload session, with exactly the signed length and MD5, for one hour; it cannot read or list the bucket. Presign and commit require the uploading user's session, and a part only counts once Kioku has listed it in the bucket with the expected size and `ETag` at completion.
- **Storage object ids** are server-generated (UUID v7 as 32 hex characters); nothing client-supplied becomes a file path or object key.
- **Out of scope.** Kioku speaks plain HTTP. TLS, HTTP-level access restrictions and DDoS protection belong in a reverse proxy or CDN in front of it. There is no virus scanning and no end-to-end encryption: files are stored as uploaded, and the server (and the storage provider) can read them.

## Deployment

### Reverse proxy

Put Kioku behind a TLS-terminating reverse proxy (nginx, Caddy, Traefik, Cloudflare, …) and set:

- `KIOKU_SECURE_COOKIES=true`, so cookies are only sent over HTTPS.
- `KIOKU_TRUSTED_PROXY_HOPS` to the number of proxies in front, e.g. `1` for one proxy, `2` for Cloudflare plus your own proxy. The client IP used for rate limiting and stored with sessions is then the `X-Forwarded-For` entry that many positions from the right, and `X-Forwarded-Host` is used for the `Origin` check. With the default `0` every client appears to come from the proxy's address, so all clients share one rate-limit bucket.
- Pass the original `Host` header (or `X-Forwarded-Host` with hops > 0); otherwise state-changing requests fail with `403 bad_origin`.
- Allow request bodies at least as large as the chunk size. Chunk requests are never larger than the chunk size the server chose, which is the *Upload chunk size* setting (default 8 MiB) or, for files above 10,000 chunks, a doubled value up to 64 MiB. A body limit of 64 MiB covers every browser upload; 64 MiB is also below Cloudflare's 100 MB request body limit, so browser uploads of any size work through Cloudflare.
- ShareX and other `POST /api/sharex/upload` requests send the **whole file in one request body**, so the proxy's body limit (and Cloudflare's 100 MB limit) is the largest file they can upload. The response is sent after the upload is stored and verified (or after at most 20 s of waiting), so allow for that in proxy timeouts.
- Set `X-Forwarded-Proto` (with trusted proxy hops) or the **Public URL** setting, so links returned to ShareX use the public scheme and host.
- Files on R2/S3 backends with [direct downloads](#direct-downloads) on are downloaded from the bucket; only the redirect passes through the proxy.
- With [direct uploads](#direct-uploads-and-cors), browser uploads to R2/S3 go to the bucket, so the proxy only carries the small presign, commit and complete requests; relayed uploads (CORS fallback, direct uploads off) are subject to the body limit above.

Example nginx server block:

```nginx
server {
    listen 443 ssl;
    server_name files.example.com;
    # ssl_certificate / ssl_certificate_key …

    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

with `KIOKU_TRUSTED_PROXY_HOPS=1` and `KIOKU_SECURE_COOKIES=true`.

### Deploying behind a Cloudflare Tunnel

One way to run Kioku without any open inbound port: a `cloudflared` container next to Kioku in the same compose project connects out to Cloudflare, and Cloudflare forwards the public hostname through the tunnel to `http://kioku:8080` on the compose network.

1. Create a tunnel in the Cloudflare dashboard and put its token in an env file next to `compose.yaml`, e.g. `cloudflared.env` with `TUNNEL_TOKEN=<token>`.
2. Add the connector to `compose.yaml`:

   ```yaml
     cloudflared:
       image: cloudflare/cloudflared:latest
       command: tunnel --no-autoupdate run
       env_file: cloudflared.env
       restart: unless-stopped
       depends_on:
         - kioku
   ```

3. Publish no ports. Remove the `ports` entry of the `kioku` service, or keep it only for maintenance on the host itself with `KIOKU_PORT=127.0.0.1:8080` in `.env`.
4. In the tunnel's public hostname settings, route the hostname (e.g. `kioku.example.com`) to the service `http://kioku:8080`. The service URL needs the `http://` scheme.
5. In `.env`: `KIOKU_TRUSTED_PROXY_HOPS=1` and `KIOKU_SECURE_COOKIES=true`. Then set **Public URL** in **Admin → Settings** to `https://kioku.example.com`, so links for ShareX, embeds and the CORS rule use the public address.
6. Keep the master key outside the data volume: put it in a separate file (64 hex characters, e.g. `openssl rand -hex 32 > master.key`, or a copy of an existing `/data/master.key` so stored credentials stay readable), owned by uid 65532 with mode `0400` (`sudo chown 65532:65532 master.key && sudo chmod 0400 master.key`), and enable the commented `secrets` entries and `KIOKU_MASTER_KEY_FILE: /run/secrets/kioku_master_key` in `compose.yaml`; the secret is mounted read-only.

Cloudflare limits each request body to 100 MB. Browser uploads are not affected (chunks are at most 64 MiB, and direct uploads go to the bucket), but single-request ShareX uploads larger than that fail.

### Data directory and backups

```text
<data-dir>/
├── kioku.db                  SQLite database (WAL mode; kioku.db-wal / -shm next to it)
├── master.key                master key, unless KIOKU_MASTER_KEY or another key file is used
├── uploads/<id>.part         built-in backend: uploads in progress, preallocated to the final size
└── blobs/<id[0..2]>/<id>     built-in backend: finished files, sharded by the first two id characters
```

Extra local backends use the same `uploads/` and `blobs/` layout below their own path. R2/S3 backends store finished files as `<prefix><id>` in their bucket. File ids are 32-hex UUID v7 values; an upload's id becomes the file's id.

The database holds users, sessions, upload token hashes, settings, embed settings, folders, file metadata, shares and the storage backend configuration, so it and the stored files belong together. A consistent backup:

1. Stop the server (or copy the database with SQLite's online backup, e.g. the `sqlite3` CLI's `.backup` command, while it runs).
2. Back up `kioku.db` together with the `-wal` file if present, and `blobs/` (and the directories of extra local backends). `uploads/` only holds unfinished uploads.
3. Back up the master key **separately**. Without it, the storage credentials in the database must be re-entered after a restore. Anyone holding both the database and the key can decrypt the storage credentials.
4. Objects in R2/S3 buckets are not covered by this; use the provider's tools.

### Health check

`GET /api/health` returns `200 {"status":"ok"}` when the database answers and `503 {"status":"unavailable"}` otherwise. `kioku healthcheck` probes it from the same host and exits with 0 or 1; the image and `compose.yaml` use it as their health check (every 30 s, 5 s timeout, 3 retries, 10 s start period).

Podman builds images in OCI format by default, which drops the image's `HEALTHCHECK` (it prints a warning). `compose.yaml` defines the check itself, so containers started through compose are monitored either way; for a plain `podman run`, build with `podman build --format docker -t kioku .` to keep it.

### Upgrading

Replace the source tree with the new version, then rebuild and restart:

```bash
docker compose up -d --build
```

or `cargo build --release` and restart the binary. Database migrations from `migrations/` are applied automatically at startup. On `SIGTERM` (Unix) or Ctrl-C the server stops accepting connections and drains open ones for up to 25 s; transfers still running then are cut off, and interrupted uploads can be resumed afterwards.

## Architecture

```text
browser SPA (web/)  ── JSON API + relayed chunk PUTs ──►  axum router (src/)  ──►  SQLite (sqlx, WAL)
  views, upload engine, WASM BLAKE3/MD5/SHA-256            auth · files · upload · shares · admin · storage
        │                                                                    │
        │ presigned part PUTs (R2/S3 direct uploads)                         ▼
        └──────────────────────────────────────────────►  Storage registry: local disk │ R2 │ S3-compatible
```

All `/api/*` routers, the raw links `/r/{token}` and `/r/{token}/{filename}`, and the PWA routes `/manifest.webmanifest`, `/sw.js` and `POST /share-target` are merged into one axum `Router`; every other `GET` falls back to `web/index.html` (history routing), and `/assets/*` serves the embedded files. A global middleware (`web::guard`) performs the `Origin` check and adds the security headers; the app's CSP is computed per response because it includes the direct-download bucket origins.

<details>
<summary><strong>Module map: <code>src/</code></strong></summary>

| Path | Responsibility |
|---|---|
| `main.rs` | Startup: `.env`, config, data directories, database, bootstrap admin, master key, storage, router, background tasks, graceful shutdown; `healthcheck` subcommand. |
| `config.rs` | Command-line flags and environment variables (clap), validation, data directory paths. |
| `crypto.rs` | `MasterKey`: loading, BLAKE3 key derivation, `seal`/`open` (XChaCha20-Poly1305). |
| `db.rs` | SQLite pool (WAL, `synchronous=NORMAL`, 5 s busy timeout, foreign keys, 8 connections), migrations, bootstrap admin. |
| `settings.rs` | `Settings` (admin settings): defaults, validation, partial updates, persistence. |
| `state.rs` | `AppState`: database pool, config, rate limiter, storage, transfer state, cached settings. |
| `error.rs` | `AppError` / `AppResult`; JSON error body `{"error":{"code","message"}}`. |
| `models.rs` | Row types for users, folders, files, shares, upload tokens (`ApiTokenRow`). |
| `util.rs` | Time, UUID v7 ids, random tokens, `Content-Disposition`, HTML and `LIKE` escaping. |
| `cleanup.rs` | Storage deletion journal (`pending_deletes`): objects of deleted files, folders and users are recorded in the deleting transaction and removed by one background worker, with retries. |
| `web.rs` | Embedded assets (rust-embed), SPA fallback with injected link-preview tags (`og:*`, `twitter:card`, `theme-color`, oEmbed link; ETag from the final HTML), `/api/health`, CSP (with direct-download origins), security headers, `Origin` check. |
| `zip.rs` | Streamed, uncompressed ZIP of a folder subtree; classic format when it fits, ZIP64 otherwise. |
| `auth/` | `extract.rs` (`AuthUser`, `AdminUser`, `ClientIp`), `handlers.rs` (register, login, logout, me, password), `api_tokens.rs` (upload token management, `TokenUser` bearer extractor, `public_base_url`), `password.rs` (Argon2id), `session.rs` (cookies, session purge), `limiter.rs` (governor rate limits). |
| `admin/` | Dashboard statistics, user management, settings endpoints. |
| `files/` | `mod.rs` (listing, search, folders, file metadata, moves, deletes, admin file list), `serve.rs` (downloads with Range/ETag, or a redirect to a direct download URL; `head_file` for `HEAD` requests), `preview.rs` (syntect highlighting, theme CSS). |
| `upload/` | `mod.rs` (upload sessions, relayed chunk receipt and hashing, completion, quota, purge of abandoned uploads), `direct.rs` (presign/commit of direct bucket parts; `ListParts`, size and MD5 `ETag` checks at completion), `sharex.rs` (`POST /api/sharex/upload`: server-side chunking and hashing of multipart uploads), `verify.rs` (read-back verification and SHA-256, also for deep verify). |
| `shares/` | `mod.rs` (share management, upload shares with deletion tokens, owner folder ZIP), `public.rs` (public share endpoints, raw links, unlock cookie, download counting), `sharex.rs` (deletion confirmation pages), `unfurl.rs` (link-preview data for `/s/<token>`: text, media, color), `embed.rs` (embed templates and placeholders, `/api/embed-settings`, live-preview rendering, `/api/oembed`). |
| `storage/` | `mod.rs` (`Storage` registry, `Backend` trait, `BuildCtx`, `DirectOpts`, `PresignedPart`, `PartInfo`, `FinishedPart`, `ObjectChecksum`), `kind.rs` (`Kind`, `Field`, `FieldKind`, `KINDS`, validation, secret masking and encryption), `api.rs` (admin API, Apply CORS rule), `probe.rs` (connection test incl. MD5/`ETag` and CORS checks), `cors.rs` (bucket CORS rule, preflight evaluation), `wire.rs` (base64 and S3 XML for the calls object_store lacks), `local.rs`, `s3.rs` (R2 + S3: multipart uploads with `Content-MD5` parts, presigned part and download URLs, `ListParts`, `HeadObject`, CORS). |

</details>

<details>
<summary><strong>Module map: <code>web/</code>, <code>crates/</code>, <code>migrations/</code></strong></summary>

| Path | Responsibility |
|---|---|
| `web/index.html` | SPA document; links the manifest and the `apple-touch-icon`. |
| `web/sw.js` | Service worker: network-first app-shell cache, share-target intake. Served at `/sw.js`. |
| `web/assets/js/pwa.js` | Service worker registration, offline banner, install prompt, app badge, native share, reading shared files. |
| `web/assets/js/app.js` | Entry point: theme, session bootstrap, routes, shell. |
| `web/assets/js/router.js`, `api.js`, `session.js`, `state.js` | History router with lazily loaded views, JSON API client, sign-in/out transitions, global state and event bus. |
| `web/assets/js/dom.js`, `format.js`, `icons.js`, `theme*.js`, `effects.js` | DOM builder (text nodes only), formatting, icons, light/dark theme, pointer effects. |
| `web/assets/js/components/` | Dialogs, menus, toasts, windowed list, preview dialog, share dialog, folder picker, app shell, background, `api-tokens.js` (upload tokens, `.sxcu` and `curl` generation), `embed-settings.js` (Link embeds card with live preview). |
| `web/assets/js/views/` | One module per page: files, shares, account, login, register, public share, admin dashboard/users/files/shares/storage/settings. |
| `web/assets/js/upload/` | `engine.js` (upload queue, direct and relayed chunks, CORS fallback, retries, resume), `hash-pool.js` + `hash-worker.js` (WASM BLAKE3 + MD5 workers), `sha256-worker.js` (streaming whole-file SHA-256), `sources.js` (file inputs, drag and drop), `panel.js` (upload panel), `network.js` (canvas view of uploads as a network of neurons that light up when verified). |
| `web/assets/js/verify.js` | Wording and confirmation for **Verify again** / **Deep verify** and the verification method. |
| `web/assets/css/` | Stylesheets. |
| `web/assets/img/` | `favicon.svg`; `icons/` with the PWA and Apple touch icons; `og/video-poster.png` (poster for video embeds). |
| `web/assets/wasm/hasher.wasm` | Built from `crates/hasher` (checked in). |
| `crates/hasher` | `kioku-hasher`: `cdylib` for `wasm32-unknown-unknown` exporting `memory`, `alloc`, `dealloc`, `hash` (BLAKE3), `hash2` (BLAKE3 followed by MD5, 48 bytes) and a streaming SHA-256 (`sha256_new`, `sha256_update`, `sha256_finish`, `sha256_free`); depends on `blake3`, `md-5` and `sha2`. |
| `migrations/0001_init.sql` | Database schema. |
| `migrations/0002_api_tokens.sql` | `api_tokens` table; `shares.delete_token_hash` for ShareX deletion links. |
| `migrations/0003_embed_settings.sql` | `embed_settings` table: per-user embed templates, color and image-only flag. |
| `migrations/0004_direct_uploads.sql` | `uploads.sha256` (uploader's whole-file SHA-256), `upload_chunks.sha256`, `files.verify_method` (`read_back` \| `bucket_checksum`). |
| `migrations/0005_part_md5.sql` | Renames `upload_chunks.sha256` to `md5`: the part MD5 of object-store uploads. |
| `migrations/0006_media_only.sql` | Renames `embed_settings.image_only` to `media_only`. |
| `migrations/0007_fk_indexes.sql` | Indexes on the folder/file references of `shares`, `uploads` and `api_tokens`, so cascading deletes do not scan those tables. |
| `migrations/0008_pending_deletes.sql` | `pending_deletes` table: the storage deletion journal. |
| `migrations/0009_corrupt_verify_method.sql` | Clears `files.verify_method` of `corrupt` files. |

</details>

### Adding a storage backend type

A backend type is one module implementing `Backend`, one `Kind` descriptor, and one entry in `KINDS`. Validation, secret masking and encryption, the connection test and the admin form are generic over `Kind`/`Field`; neither the rest of the server nor the frontend needs changes.

1. **Implement the trait** (`src/storage/mod.rs`) in a new module, e.g. `src/storage/webdav.rs`:

   ```rust
   #[async_trait::async_trait]
   pub trait Backend: Send + Sync + 'static {
       async fn begin_upload(&self, id: &str, size: u64) -> AppResult<Option<String>>;
       async fn put_chunk(&self, id: &str, session: Option<&str>, index: u32, offset: u64, data: Bytes, md5: Option<[u8; 16]>) -> AppResult<Option<String>>;
       async fn finish_upload(&self, id: &str, session: Option<&str>, parts: Vec<FinishedPart>) -> AppResult<Option<String>>;
       async fn abort_upload(&self, id: &str, session: Option<&str>) -> AppResult<()>;
       async fn read(&self, id: &str, range: Option<Range<u64>>) -> AppResult<ByteStream>;
       async fn delete(&self, id: &str) -> AppResult<()>;
       fn local_path(&self, _id: &str) -> Option<PathBuf> { None }
       async fn direct_url(&self, _id: &str, _opts: DirectOpts<'_>) -> AppResult<Option<String>> { Ok(None) }
       fn direct_origin(&self) -> Option<String> { None }
       fn bucket_checksums(&self) -> bool { false }
       fn direct_uploads(&self) -> bool { false }
       async fn presign_part(&self, _id: &str, _session: &str, _index: u32, _len: u64, _md5: &[u8; 16]) -> AppResult<Option<PresignedPart>> { Ok(None) }
       async fn list_parts(&self, _id: &str, _session: &str) -> AppResult<Vec<PartInfo>> { /* error */ }
       async fn object_checksum(&self, _id: &str) -> AppResult<ObjectChecksum> { /* error */ }
       async fn check_cors(&self, _origin: &str) -> CorsCheck { CorsCheck::not_applicable() }
       async fn apply_cors(&self, _origin: &str) -> Option<CorsApply> { None }
   }
   ```

   Contract: `begin_upload` may return a session token (persisted as `uploads.backend_upload_id`, e.g. a multipart upload id). `put_chunk` must accept chunks concurrently and out of order and may be repeated for the same index (last write wins); it may return a part id (persisted per chunk); `md5` is the part's MD5 for backends with bucket checksums. `finish_upload` receives every part (`FinishedPart { part_id }`) in index order, must handle zero-byte objects, and returns the object's `ETag` if the backend reports one. `abort_upload` and `delete` are idempotent. `read` returns exactly the requested half-open range and `AppError::not_found` for a missing object. Wrap provider errors with `backend_error(…)`: the message is shown to admins in connection tests and logged, while clients get a generic 500. `local_path` is only for backends with a real file path (enables positional reads during verification).

   `size` in `begin_upload` is a hint: ShareX uploads do not know their final size up front and pass the bytes read so far plus one (a lower bound) unless the whole file fit into the first chunk.

   Optional: a backend that can hand out short-lived URLs from which clients download an object themselves implements `direct_url` (with `DirectOpts { filename, mime, inline }` describing the content type and disposition the response must carry; it should be pure computation without a request to the backend) and `direct_origin` (`scheme://host[:port]` of those URLs, added to the app's CSP). The default implementations keep downloads streamed through the server.

   Optional, for object stores: `bucket_checksums` returning true makes Kioku trust the backend's MD5 checks instead of reading files back, which requires `list_parts` (part sizes and `ETag`s) and `object_checksum` (object size and `ETag`). `direct_uploads` plus `presign_part` let browsers upload parts themselves (bound to the given length and MD5), with `check_cors` and `apply_cors` behind the connection test and the Apply CORS rule button. The defaults keep a backend on the relay and read-back path.

2. **Describe the kind** with a `Kind` (`src/storage/kind.rs`):

   ```rust
   pub static KIND: Kind = Kind {
       id: "webdav",                       // stored in storage_backends.kind; never change it
       label: "WebDAV",
       description: "…",
       fields: &[
           Field { key: "url", label: "Server URL", kind: FieldKind::Text, required: true,
                   default: None, placeholder: "https://…", help: "…" },
           Field { key: "password", label: "Password", kind: FieldKind::Secret, required: true,
                   default: None, placeholder: "", help: "" },
       ],
       build,                              // fn(&Map<String, Value>, &BuildCtx) -> anyhow::Result<Arc<dyn Backend>>
   };
   ```

   `FieldKind` is `Text`, `Secret`, `Number`, `Bool` or `Select(&[(value, label)])`. `build` receives a validated config (every field present or defaulted; read it with the helpers `kind::text`, `kind::required_text`, `kind::flag`) and a `BuildCtx`. It runs on a blocking thread; when `BuildCtx::probe` is true the instance only serves a connection test and should use short timeouts instead of long retries. `Secret` fields are encrypted in the database and decrypted only for `build`.

3. **Register it**: declare the module in `src/storage/mod.rs` (`mod webdav;`) and add it to the registry in `src/storage/kind.rs`:

   ```rust
   pub static KINDS: &[&Kind] = &[&local::KIND, &s3::R2, &s3::S3, &webdav::KIND];
   ```

   The order of `KINDS` is the order of the cards in **Add storage**.

## HTTP API

JSON in and out; errors are `{"error":{"code":"snake_case","message":"…"}}`. Authentication is the `kioku_session` cookie, except for `POST /api/sharex/upload`, which accepts only an upload token (`Authorization: Bearer kioku_…`). "user" means any active signed-in account; for "owner/admin" endpoints other users' objects answer 404.

<details>
<summary><strong>Endpoint reference</strong></summary>

**Health, config, authentication**

| Method | Path | Access | Purpose |
|---|---|---|---|
| `GET` | `/api/health` | public | Database liveness (`200` / `503`). |
| `GET` | `/manifest.webmanifest` | public | Web app manifest generated from the site name. |
| `GET` | `/sw.js` | public | Service worker (`Service-Worker-Allowed: /`). |
| `POST` | `/share-target` | public | Share-target fallback when no service worker handles it: `303 See Other` to `/files`. |
| `GET` | `/api/config` | public | `site_name`, `registration_enabled`, `public_shares_enabled`, `max_share_days`. |
| `POST` | `/api/auth/register` | public | Create an account (`pending` or `active`); no session. |
| `POST` | `/api/auth/login` | public | Sign in; sets `kioku_session`. |
| `POST` | `/api/auth/logout` | user | Sign out. |
| `GET` | `/api/auth/me` | user | Current user and usage (`used_bytes`, effective `quota_bytes`). |
| `POST` | `/api/auth/password` | user | Change password; revokes other sessions. |
| `GET`, `POST` | `/api/auth/tokens` | user | List own upload tokens; create one `{name, folder_id?, link_kind?, share_expiry_days?}` → `{token, secret}` (the only time the secret is returned). |
| `DELETE` | `/api/auth/tokens/{id}` | user | Revoke an own upload token. |
| `GET`, `PUT`, `DELETE` | `/api/embed-settings` | user | Own embed settings (`GET` also returns the defaults and the placeholder list); replace them as a whole (`400 invalid_embed`); reset to defaults. |
| `POST` | `/api/embed-settings/render` | user | Render `{settings?, share_id?}` (unsaved or stored settings, against one of your shares or a built-in sample) for the live preview. |
| `GET` | `/api/oembed?token=` | public | oEmbed JSON (`author_name`, `provider_name`, `provider_url`) for a valid share without password whose author line is non-empty; 404 otherwise. |

**Files and folders**

| Method | Path | Access | Purpose |
|---|---|---|---|
| `GET` | `/api/fs?folder_id=` | user | Listing of an own folder (root when omitted), with breadcrumbs. |
| `GET` | `/api/fs/search?q=` | user | Name search in own files and folders (max 200 each). |
| `POST` | `/api/fs/delete` | user | Bulk delete `{file_ids, folder_ids}` (folders recursively). |
| `POST` | `/api/folders` | user | Create folder. |
| `PATCH`, `DELETE` | `/api/folders/{id}` | user | Rename/move, delete recursively. |
| `GET` | `/api/folders/{id}/zip` | owner/admin | Streamed ZIP of the subtree (corrupt files skipped). |
| `GET`, `PATCH`, `DELETE` | `/api/files/{id}` | owner/admin (`PATCH`: owner) | Metadata, rename/move, delete. |
| `POST` | `/api/files/{id}/verify` | owner/admin | Re-run the read-back verification (**Deep verify** for files with `verify_method: "bucket_checksum"`); answers `202` with status `verifying`. File objects carry `verify_method` (`read_back` \| `bucket_checksum` \| `null`). |
| `GET`, `HEAD` | `/api/files/{id}/download[?inline=1]` | owner/admin | Download with `Range`, `ETag` (the root hash). `HEAD`: headers only, not counted, never redirected. |
| `GET` | `/api/files/{id}/preview` | owner/admin | Highlighted text preview (`415 no_preview` otherwise). |
| `GET` | `/api/preview/theme.css` | public | Syntax highlighting theme for both color schemes. |

**Uploads**

| Method | Path | Access | Purpose |
|---|---|---|---|
| `POST` | `/api/uploads` | user | Start an upload `{folder_id, path, size}`; intermediate folders of `path` are created. The Upload object carries `direct` (chunks may go straight to the bucket) and `bucket_checksums` (the whole-file `sha256` is required at completion). |
| `GET` | `/api/uploads` | user | Own uploads in progress. |
| `GET`, `DELETE` | `/api/uploads/{id}` | user | Upload state including `received` chunk indices; abort. |
| `PUT` | `/api/uploads/{id}/chunks/{index}` | user | Relayed chunk: raw body with `X-Chunk-Hash` (BLAKE3) and optionally `X-Chunk-Md5`. |
| `POST` | `/api/uploads/{id}/chunks/{index}/presign` | user | `{blake3, md5}` → `{url, method: "PUT", headers, expires_at}`: presigned part URL for a direct upload; `headers` holds the signed `Content-MD5`. `409 not_direct` when the upload cannot go to the bucket directly; `429 rate_limited` above 64 per second. |
| `POST` | `/api/uploads/{id}/chunks/{index}/commit` | user | `{etag}` → 204: marks a presigned chunk as received. `409 not_presigned` when the chunk was not presigned. |
| `POST` | `/api/uploads/{id}/complete` | user | Finish with `{root_hash, sha256?}`; `sha256` (whole file, hex) is required for R2/S3 (`400 missing_sha256`, `400 invalid_sha256`). Errors: `409 incomplete_upload`, `422 root_hash_mismatch`, `422 checksum_mismatch` (the stored object's size differs; the upload is discarded). |
| `POST` | `/api/sharex/upload` | upload token | Multipart upload of one file; returns `url`, `raw_url`, `page_url`, `deletion_url`, `file`. See [Upload endpoint](#upload-endpoint). |

**Shares**

| Method | Path | Access | Purpose |
|---|---|---|---|
| `POST`, `GET` | `/api/shares` | user | Create a share; list own shares, newest first (`?limit=&offset=`, limit default 100, max 500; answers `items` and `total`). Share objects carry `raw_url` (`/r/<code>.<ext>`) for file shares without a password, otherwise `null`. |
| `DELETE` | `/api/shares/{id}` | owner/admin | Revoke. |
| `GET` | `/api/public/shares/{token}` | public | Share metadata (`name`, `owner` and file details are `null` until a password-protected share is unlocked). |
| `POST` | `/api/public/shares/{token}/unlock` | public | Submit the share password; sets the unlock cookie. |
| `GET` | `/api/public/shares/{token}/fs?folder_id=` | public | Listing inside a shared folder: folders as `id`, `name`; files as `id`, `name`, `size`, `mime`, `sha256`, `status`. |
| `GET`, `HEAD` | `/api/public/shares/{token}/files/{file_id}/download[?inline=1]` | public | Download a shared file (`HEAD` not counted). |
| `GET` | `/api/public/shares/{token}/files/{file_id}/preview` | public | Text preview of a shared file. |
| `GET` | `/api/public/shares/{token}/zip[?folder_id=]` | public | ZIP of a shared folder (verified files only). |
| `GET`, `HEAD` | `/r/{token}`, `/r/{token}/{filename}` | public | Raw link of a file share (redirects to `/s/<token>` when password-protected; `HEAD` not counted). |
| `GET`, `POST` | `/api/sharex/delete/{delete_token}` | public (deletion token) | HTML confirmation page; the form post deletes the file and its share. |

**Administration** (admin only)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/admin/stats` | Counts of users, files, shares, uploads; default backend; free/total space of the data directory's volume. |
| `GET` | `/api/admin/users?q=&status=` | Users with `used_bytes` and `file_count`. |
| `PATCH`, `DELETE` | `/api/admin/users/{id}` | Change `status`, `role`, `quota_bytes`, `password`; delete with all data. |
| `GET`, `PUT` | `/api/admin/settings` | Read / partially update the admin settings. |
| `GET` | `/api/admin/files?q=&owner_id=&status=&limit=&offset=` | All files, newest first (limit default 100, max 500). |
| `GET` | `/api/admin/shares?q=&limit=&offset=` | All shares, newest first (`q` matches the target name or the owner; limit default 100, max 500). |
| `GET` | `/api/admin/storage/kinds` | Backend types with their form fields. |
| `GET`, `POST` | `/api/admin/storage/backends` | List backends (status, usage, masked config); create one. |
| `PATCH`, `DELETE` | `/api/admin/storage/backends/{id}` | Update name/config/enabled; delete an unused backend. |
| `POST` | `/api/admin/storage/backends/{id}/default` | Make it the default for new uploads. |
| `POST` | `/api/admin/storage/backends/{id}/test` | Connection test with the saved config. The result `{ok, latency_ms, step, error, cors, cors_detail, warning}` includes the CORS check for direct uploads; `warning` reports degradations such as `ETag`s that are not MD5s. |
| `POST` | `/api/admin/storage/test` | Connection test with an unsaved `{kind, config, id?}`. |
| `POST` | `/api/admin/storage/backends/{id}/cors` | Apply CORS rule: `{applied, rule, error}`; `rule` is the JSON rule to paste when `applied` is false. `409 cors_not_applicable` for backends without direct uploads. |

</details>

## Development

```bash
cargo build            # debug build
cargo run              # serve on 0.0.0.0:8080 with ./data
RUST_LOG=kioku=debug,tower_http=debug cargo run
```

The workspace sets `opt-level = 2` for all dependencies even in debug builds, because hashing, Argon2 and syntax highlighting are unusably slow unoptimized. Release builds use `opt-level = 3`, thin LTO, one codegen unit and stripped symbols.

**Web assets.** `web/` is embedded with rust-embed. Debug builds read the files from `web/` on disk on every request, so frontend changes need only a browser reload. Release builds embed `web/` at compile time; rust-embed does not notice added or removed files, so force a rebuild of the embedding module after doing that:

```bash
touch src/web.rs
cargo build --release
```

There is no frontend build step: the browser loads the ES modules in `web/assets/js/` as they are.

**WASM hasher.** `crates/hasher` (package `kioku-hasher`) compiles to `web/assets/wasm/hasher.wasm` and exports `hash` (BLAKE3), `hash2` (BLAKE3 and MD5 of one buffer in a single call, 48 bytes) and a streaming SHA-256 for whole files. `.cargo/config.toml` enables `+simd128` for the `wasm32-unknown-unknown` target. The built file is checked in; after changing the crate, rebuild and copy it:

```bash
rustup target add wasm32-unknown-unknown
cargo build -p kioku-hasher --target wasm32-unknown-unknown --release
cp target/wasm32-unknown-unknown/release/kioku_hasher.wasm web/assets/wasm/hasher.wasm
```

The Docker build always runs these steps, so the image's hasher is built from source.

**Database.** sqlx is used with runtime queries only (no compile-time checked macros, no `DATABASE_URL` needed). The schema lives in `migrations/` (`0001_init.sql` to `0009_corrupt_verify_method.sql`) and is applied by `sqlx::migrate!` at startup; schema changes go into a new numbered file, since applied migrations must not change.

**Project layout**

```text
.
├── Cargo.toml / Cargo.lock      server crate `kioku` + workspace
├── .cargo/config.toml           WASM target flags
├── crates/hasher/               BLAKE3, MD5 and SHA-256 hasher for the browser (wasm32-unknown-unknown)
├── migrations/                  database schema (0001_init.sql … 0009_corrupt_verify_method.sql)
├── src/                         server (see Architecture)
├── web/                         embedded single-page app
├── docs/banner.svg              README banner
├── Dockerfile / compose.yaml    container build and deployment
└── .env.example                 configuration template
```

There is no automated test suite in the repository yet.

## Limitations

- **No built-in TLS.** Run it behind a reverse proxy or CDN for HTTPS.
- **No moving files between storage backends.** Files stay on the backend they were uploaded to; a backend that still holds files or uploads cannot be deleted. Changing a backend's connection settings does not copy data.
- **ZIP downloads are uncompressed** (stored entries), streamed without buffering the archive.
- **Single instance.** State such as upload locks, the chunk memory budget, the verification queue and rate limits lives in process memory next to a local SQLite file; running several instances against the same data directory is not supported. Rate limits reset on restart.
- **File size** is limited to 625 GiB per file by the 10,000-chunk × 64 MiB scheme, in addition to the *Maximum file size* setting.
- **Automatic read-back only on local storage.** Files on local disk are re-read after each upload and at startup when still pending; files on R2/S3 rely on the bucket's checksums and are only read back on **Deep verify**. There is no scheduled re-scan of stored files.
- **Bucket verification relies on MD5 `ETag`s.** On R2 and S3 the parts are protected by MD5, not SHA-256, because R2 rejects SHA-256 part checksums; the whole-file SHA-256 comes from the uploader and is only recomputed by **Deep verify**. The R2 path has been verified against a real Cloudflare R2 bucket: direct browser uploads, relayed uploads, ShareX uploads, zero-byte files, signed downloads, deep verify and the CORS check. Providers whose `ETag`s are not MD5s are verified by a read-back instead.
- **Resume needs the file again.** Browsers cannot reopen a file after a reload, so an interrupted upload continues once the same file (same name, size and modification time, same target folder) is added again within 7 days and before the server purges the upload.
- **Shares with a download limit** serve whole files only (no resumable or ranged downloads, no in-browser media seeking) and have no previews. Download limits apply to file shares only.
- **ShareX uploads are single requests**: no resume, and the whole file must fit through any request body limit in front of Kioku (Cloudflare: 100 MB). Without a `Content-Length` header, the configured chunk size is used as is, so such a file can have at most 10,000 × *Upload chunk size* bytes.
- **Direct download links cannot be recalled**: a signed bucket URL stays valid until its lifetime ends (default 5 minutes, at most 24 hours), even after the share is revoked or the account disabled.
- **Upload tokens are only visible to their owner**; admins cannot list or revoke them (disabling the account stops them).
- **Previews** cover images, video and audio (as far as the browser can play them) and text/code. Text previews show the first 512 KiB; lines longer than 5,000 characters disable highlighting. Other formats (PDF, office documents, archives, …) are download-only.
- **No generated thumbnails or video frames**: share-page cards of videos use one static poster image, and other non-image files show the Kioku icon. Custom embed text applies to share pages only; direct links unfurl as the bare media. Unfurlers cache cards (Discord: about 30 minutes), so changes show up with a delay.
- **Account recovery** works only through an admin password reset; there is no e-mail or self-service reset.
- **No trash, versioning or deduplication**: deleting a file or folder is final. The entry disappears at once; the stored data is removed in the background and retried if the storage backend cannot be reached.
- **Sessions** have a fixed lifetime from sign-in and are not extended by activity.
- **PWA features depend on the browser**: installation and offline start need a secure context and service-worker support; the share target needs an installed app in a Chromium-based browser on Android or desktop (not iOS); app badges and the native share sheet only appear where the platform provides them. Offline, only the app shell opens; files and listings need the server.
- **The browser needs** ES modules, module Web Workers and WebAssembly; the interface uses native `<dialog>` and the Popover API, so it targets current browsers.
