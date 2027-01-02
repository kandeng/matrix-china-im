# Installation

A from-scratch, single-host guide for **Ubuntu 22.04**. It installs, in dependency
order, everything needed to run the three **matrix-china-im** bridges (WeChat =
Rust `:9001`, WeCom = TS `:9002`, DingTalk = TS `:9003`) against a **Synapse**
homeserver: prerequisites/toolchains, PostgreSQL, optional Caddy, Synapse, Element
Web (the chat + control-room client), and the bridges — each as a **systemd**
service. A single consolidated section (§7) covers start/stop/restart/status and
journal logs for **all** services, and every component includes an **uninstall**
step.

> **Scope.** This is the *install* guide. Day-2 operations (secrets, safe-stop
> internals, backup/restore/upgrade, metrics, log rotation, control-room authz) live
> in [`deployment-ops.md`](operation/deployment-ops.md); the design rationale in
> [`design01.md`](specs/design01.md). Runtime chat/operation — connecting your
> WeChat / WeCom / DingTalk accounts, portal rooms, the control room, and the
> security policy — is in [`usage.md`](usage.md).

---

## Architecture at a glance

v1 is a **single host over loopback**
([`deployment-ops.md` I.9](operation/deployment-ops.md#i9-single-host-loopback--docker-deferred)).
Nothing is exposed to the network by default:

```
   Element Web (browser)                <-- you chat + manage control rooms here
        |  HTTPS via Caddy (prod) | plain HTTP on localhost (lab)
        v
   [ Caddy reverse proxy  :443 / :8448 ]   (OPTIONAL - TLS / domain / federation)
        |
        v
   Synapse homeserver  127.0.0.1:8008
        |  database -> PostgreSQL (prod) / SQLite (lab)
        |  app_service_config_files -> registration-{wechat,wecom,dingtalk}.yaml
        ^                 ^                  ^
        | :9001           | :9002            | :9003     (loopback only)
   [ WeChat (Rust) ] [ WeCom (TS) ]   [ DingTalk (TS) ]  <-- the bridges (appservices)
```

**Docker is deferred** — `systemd` is the only supported deployment path in v1.

### What you need to install

| Component | Section | Required? | Why |
|---|---|---|---|
| Base packages + FFmpeg + toolchains | [§1](#1-prerequisites) | **Required** | FFmpeg (media transcode), Node ≥ 20 + pnpm ≥ 9 (TS bridges), Rust (WeChat bridge), chrony/NTP. |
| **PostgreSQL** | [§2](#2-postgresql) | Recommended (prod) | Synapse's database. SQLite is fine for a lab only. |
| **Caddy** | [§3](#3-caddy-optional) | **Optional** | TLS/HTTPS, public domain, Element Web over HTTPS, federation. Not needed on loopback; never needed by the bridges. |
| **Synapse** | [§4](#4-synapse) | **Required** | The Matrix homeserver the bridges register against. |
| **Element Web** | [§5](#5-element-web) | **Required to chat** | The bridges have no UI; Element Web is how you read/send messages and run control-room `!`-commands. |
| **matrix-china-im bridges** | [§6](#6-matrix-china-im-bridges) | **Required** | The three appservices. |

---

## 1. Prerequisites

Everything you install before the components themselves: base packages (incl.
FFmpeg), the Node/pnpm toolchain (WeCom + DingTalk), and Rust (WeChat).

### 1.1 Base system packages

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl wget ca-certificates gnupg lsb-release \
                    apt-transport-https git build-essential pkg-config \
                    ffmpeg chrony
```

- **FFmpeg** is required by BOTH the TS and Rust media-transcode paths and is a
  **hard** dependency for WeChat SILK voice notes.
- **chrony** keeps the clock synced — AMSS rejects inbound timestamps with more
  than +60 s skew.

### 1.2 Node.js ≥ 20 + pnpm ≥ 9

```bash
# Node.js 20 (NodeSource) — or use nvm if you prefer
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo corepack enable && sudo corepack prepare pnpm@9 --activate
```

### 1.3 Rust stable + cargo

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

### 1.4 Verify

```bash
node -v && pnpm -v && rustc -V && cargo -V
# From the repo root (after cloning in §6), verifies ffmpeg/ffprobe:
./deploy/scripts/check-deps.sh
```

---

## 2. PostgreSQL

Synapse's database. Default Synapse uses **SQLite** (single-process, lab only);
for anything real use **PostgreSQL**. Install it before Synapse (§4) so Synapse can
be pointed at it on first run.

### 2.1 Install

```bash
sudo apt install -y postgresql
```

The Debian/Ubuntu package registers a **system** service `postgresql.service`
(managing all clusters) and creates a default cluster (`main`) on port `5432`.

### 2.2 Create the Synapse database and role

```bash
sudo -u postgres psql -c "CREATE USER synapse_user WITH PASSWORD 'REPLACE-strong-password';"
sudo -u postgres psql -c "CREATE DATABASE synapse OWNER synapse_user ENCODING 'UTF8' LOCALE 'C' TEMPLATE template0;"
```

Keep this password — you paste it into Synapse's `homeserver.yaml` in §4.3.

### 2.3 systemd service

The packaged service is `postgresql.service` (system scope); per-cluster control is
via `postgresql@<cluster>.service` (e.g. `postgresql@14-main.service`). It is
enabled and started by the package; confirm and manage it in §7. To (re)start a
specific cluster:

```bash
sudo systemctl enable postgresql          # already done by the package
sudo pg_ctlcluster 14 main restart        # version-specific cluster control
```

### 2.4 Verify

```bash
sudo -u postgres psql -c '\l' | grep synapse      # database exists
pg_isready -h localhost -p 5432                    # accepting connections
```

### 2.5 Uninstall

```bash
sudo systemctl stop postgresql
sudo apt purge -y postgresql postgresql-common    # (destructive: removes clusters)
sudo rm -rf /var/lib/postgresql /etc/postgresql
```

---

## 3. Caddy (optional)

Caddy is an **optional** reverse proxy that provides automatic HTTPS (Let's
Encrypt). You need it only for TLS, a public domain, serving Element Web over
HTTPS, or federation.

### 3.1 Do you need it?

- **Loopback lab (single host, no public access):** **No.** Run Synapse on
  `http://127.0.0.1:8008`, serve Element Web over plain HTTP on `localhost` (§5),
  and connect. The bridges talk to Synapse on loopback and **never** need Caddy.
- **You DO need a reverse proxy when you want any of:** a real **public domain** +
  **HTTPS**; to serve **Element Web from a browser over HTTPS** (an HTTPS page
  cannot talk to an `http://` homeserver — mixed-content is blocked);
  **federation** (TLS on `:8448`); or to expose Synapse beyond loopback.

Point your DNS `A`/`AAAA` records at the host **before** installing so Caddy can
issue certificates.

### 3.2 Install (official repo)

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

### 3.3 Caddyfile (reverse-proxy Synapse)

`sudo nano /etc/caddy/Caddyfile`:

```caddyfile
# Client API on your real domain (Caddy obtains/renews TLS automatically)
matrix.example.com {
    reverse_proxy 127.0.0.1:8008
}

# Federation port (only if you federate)
example.com:8448 {
    reverse_proxy 127.0.0.1:8008
}
```

The **Element Web** server block is added in §5.3. Validate + apply:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile   # syntax check
sudo systemctl reload caddy                          # apply without downtime
```

> Keep Synapse's `server_name` (§4.4), the public hostname, and the bridges'
> `DOMAIN` env value consistent.

### 3.4 systemd service

The package registers a **system** service `caddy.service` (config
`/etc/caddy/Caddyfile`), enabled + started on install. Manage it in §7; note Caddy
also supports a graceful `reload` after config edits (§7.4).

### 3.5 Uninstall

```bash
sudo systemctl stop caddy
sudo apt purge -y caddy
sudo rm -rf /etc/caddy /var/lib/caddy /var/log/caddy
sudo rm -f /etc/apt/sources.list.d/caddy-stable.list \
           /usr/share/keyrings/caddy-stable-archive-keyring.gpg
```

---

## 4. Synapse

The Matrix homeserver. Two supported install methods — pick one. **Option A (DEB
package, system service)** is the standard path; **Option B (pip venv, user
service)** is what the reference production host runs (a `--user` unit backed by
PostgreSQL).

### 4.1 Option A — official DEB package (system service `matrix-synapse`)

```bash
sudo wget -O /usr/share/keyrings/matrix-org-archive-keyring.gpg \
  https://packages.matrix.org/debian/matrix-org-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/matrix-org-archive-keyring.gpg] \
  https://packages.matrix.org/debian/ $(lsb_release -c -s) main" \
  | sudo tee /etc/apt/sources.list.d/matrix-org.list
sudo apt update
sudo apt install -y matrix-synapse-py3     # prompts for server_name — use your real domain
```

- Config: `/etc/matrix-synapse/homeserver.yaml`
- Service: `matrix-synapse.service` (system scope)
- State/media: `/var/lib/matrix-synapse/`

### 4.2 Option B — pip venv (user service)

```bash
sudo apt install -y python3-venv python3-pip
python3 -m venv ~/synapse-venv
~/synapse-venv/bin/pip install --upgrade pip
~/synapse-venv/bin/pip install "matrix-synapse[postgres]"

mkdir -p ~/synapse-data
~/synapse-venv/bin/python -m synapse.app.homeserver \
  --server-name my.domain.example \
  --config-path ~/synapse-data/homeserver.yaml \
  --generate-config --report-stats=no
```

Create the **user** unit `~/.config/systemd/user/matrix-synapse.service` (the
reference host names it `dsh-synapse.service`):

```ini
[Unit]
Description=Synapse Matrix homeserver (venv, user scope)
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=notify
ExecStart=%h/synapse-venv/bin/python -m synapse.app.homeserver \
  --config-path %h/synapse-data/homeserver.yaml
Restart=on-failure
RestartSec=3
StandardOutput=journal
StandardError=journal
SyslogIdentifier=synapse

[Install]
WantedBy=default.target
```

Enable linger so a `--user` service survives logout and starts at boot:

```bash
systemctl --user daemon-reload
loginctl enable-linger "$USER"
```

### 4.3 Database configuration

For a lab you can keep the generated **SQLite** default. For production, point
Synapse at the PostgreSQL DB from §2 by editing `homeserver.yaml`:

```yaml
database:
  name: psycopg2
  args:
    user: synapse_user
    password: REPLACE-strong-password     # the password from §2.2
    database: synapse
    host: localhost
    cp_min: 5
    cp_max: 10
```

### 4.4 Key `homeserver.yaml` settings for the bridges

- `server_name:` — your domain. **This must equal the bridges' `DOMAIN`** env value
  (ghost MXIDs and the control-room alias derive from it).
- Confirm the listener binds loopback `127.0.0.1:8008` (default `listeners`).
- `registration_shared_secret:` — auto-generated; used to create the first admin
  (§4.6). Keep it secret.
- `app_service_config_files:` — add the three bridge registrations (§6.4).

### 4.5 systemd service

- **Option A:** system service `matrix-synapse.service` (enabled by the package).
- **Option B:** user service `matrix-synapse.service` (or `dsh-synapse.service`)
  created in §4.2.

Start/stop/restart/status and journal for both are consolidated in §7. **Restart
Synapse after every `homeserver.yaml` change** (§7.4).

### 4.6 Create your first admin user

```bash
# Option A (system):
sudo register_new_matrix_user \
  -c /etc/matrix-synapse/homeserver.yaml http://127.0.0.1:8008
# Option B (venv):
~/synapse-venv/bin/register_new_matrix_user \
  -c ~/synapse-data/homeserver.yaml http://127.0.0.1:8008
```

### 4.7 Verify

```bash
curl -s http://127.0.0.1:8008/_matrix/client/versions   # JSON => Synapse is up
```

### 4.8 Uninstall

```bash
# Option A (DEB)
sudo systemctl stop matrix-synapse
sudo apt purge -y matrix-synapse-py3
sudo rm -rf /etc/matrix-synapse /var/lib/matrix-synapse /var/log/matrix-synapse
sudo rm -f /etc/apt/sources.list.d/matrix-org.list \
           /usr/share/keyrings/matrix-org-archive-keyring.gpg

# Option B (venv user service)
systemctl --user disable --now matrix-synapse
rm -f ~/.config/systemd/user/matrix-synapse.service
systemctl --user daemon-reload
rm -rf ~/synapse-venv ~/synapse-data

# Drop the Synapse database (DESTRUCTIVE — only if you created it in §2)
sudo -u postgres psql -c "DROP DATABASE IF EXISTS synapse;"
sudo -u postgres psql -c "DROP USER IF EXISTS synapse_user;"
```

---

## 5. Element Web

The bridges provide **no chat UI**. Element Web (browser) is how you read/send
messages and — importantly — **manage the control room**. This guide covers the
**web** version only (no desktop client). Element Web is a **static** bundle: it is
normally served by the Caddy you installed in §3, so it usually needs **no separate
systemd service**; an optional standalone unit is provided in §5.4.

### 5.1 Download and extract

```bash
sudo mkdir -p /var/www/element
# Download the latest element-web release tarball from
#   https://github.com/element-hq/element-web/releases
# then extract it into /var/www/element (so you get /var/www/element/index.html).
```

### 5.2 Configure `config.json`

Point Element Web at your homeserver. Create `/var/www/element/config.json`:

```bash
sudo tee /var/www/element/config.json >/dev/null <<'JSON'
{
  "default_server_config": {
    "m.homeserver": { "base_url": "https://matrix.example.com" }
  },
  "disable_guests": true
}
JSON
```

- **Production (via Caddy/TLS):** `"base_url": "https://matrix.example.com"`.
- **Loopback lab (plain HTTP):** `"base_url": "http://127.0.0.1:8008"` — an
  HTTP-served Element page talking to an HTTP homeserver is fine (no mixed content).

### 5.3 Serve it via Caddy (§3)

Add a server block to `/etc/caddy/Caddyfile`:

```caddyfile
element.example.com {
    root * /var/www/element
    file_server
}
```

Then `sudo systemctl reload caddy`. For a loopback lab you can instead serve it
locally with the optional unit in §5.4.

### 5.4 Optional standalone systemd service

Only if you are **not** serving Element Web through the §3 Caddy. This unit runs a
Caddy static file-server on loopback (requires `caddy` installed):

```ini
# /etc/systemd/system/element-web.service  (OPTIONAL)
[Unit]
Description=Element Web static client (standalone, loopback)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/caddy file-server --root /var/www/element --listen 127.0.0.1:8081 --no-browse
Restart=on-failure
RestartSec=3
StandardOutput=journal
StandardError=journal
SyslogIdentifier=element-web

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now element-web     # manage in §7
```

Open `http://127.0.0.1:8081` (lab) or `https://element.example.com` (prod) and sign
in with the admin user from §4.6.

### 5.5 Manage the control room

Each bridge's appservice bot creates and owns a **control room** with the canonical
alias `#matrix-china-<label>-control:<domain>` (`<label>` = `wechat_personal` |
`wecom` | `dingtalk`), at power level 100, invite-only. From Element Web:

1. In the bridge env file (§6.2) set `CONTROL_ROOM_ADMINS` (your operator MXID) and,
   if you create the room yourself, `CONTROL_ROOM_IDS` (see
   [`deployment-ops.md` — Control room (I.11)](operation/deployment-ops.md#control-room-i11)).
2. Join the control room (accept the bot's invite).
3. Send operator commands — `!status`, `!list-portals`, `!retry-failed`,
   `!<platform> login`, `!help`. They are honored **only** in a control room and
   **only** for allowlisted senders at power level ≥ `CONTROL_ROOM_MIN_PL_WRITE`
   (default 50); everything else is refused (fail-closed) and logged.

No Caddy- or Synapse-specific setup is needed for the control room beyond a client
and the bridge env — it is an ordinary Matrix room with a bridge-side authz gate.

### 5.6 Uninstall

```bash
# If you added the optional standalone unit:
sudo systemctl disable --now element-web
sudo rm -f /etc/systemd/system/element-web.service
sudo systemctl daemon-reload
# Remove the files and the Caddy server block (then reload caddy):
sudo rm -rf /var/www/element
```

---

## 6. matrix-china-im bridges

Assumes the repo is cloned at `~/matrix-china-im` (the shipped systemd units use
`%h/matrix-china-im`; adjust paths if you cloned elsewhere).

### 6.1 Get the source and build

```bash
git clone https://github.com/kandeng/matrix-china-im.git ~/matrix-china-im
cd ~/matrix-china-im

pnpm install --frozen-lockfile                 # TS workspace (core, wecom, dingtalk)
cargo fetch --locked                           # Rust workspace (wechat-bridge)

pnpm -r build                                  # emits packages/*/dist/main.js
cargo build --release -p matrix-china-wechat   # emits the Rust release binary
```

### 6.2 Configure the env files (0600)

```bash
cd ~/matrix-china-im/deploy/env
for b in wechat wecom dingtalk; do cp "$b.env.example" "$b.env"; chmod 0600 "$b.env"; done
chmod 0700 ~/matrix-china-im/deploy/env
cd ~/matrix-china-im
```

Set at minimum in each `*.env`:
- `DOMAIN` = Synapse's `server_name` (§4.4),
- `HOMESERVER_URL=http://127.0.0.1:8008`,
- the platform credentials (`WECOM_*` / `DINGTALK_*`),
- `REGISTRATION_PATH` (used by the units' `ExecStart`),
- `CONTROL_ROOM_ADMINS` / `CONTROL_ROOM_IDS` (§5.5),
- reconcile `AS_TOKEN` / `HS_TOKEN` with the registrations from §6.3.

Personal WeChat stays **off** unless you explicitly opt in
([`deployment-ops.md` — Personal-WeChat opt-in](operation/deployment-ops.md#personal-wechat-opt-in-experimental)).

### 6.3 Generate the registrations

```bash
cd ~/matrix-china-im
# WeChat (Rust) — writes the file at the given path
crates/wechat-bridge/target/release/matrix-china-wechat \
  --generate-registration deploy/synapse/registration-wechat.yaml
# WeCom / DingTalk (TS) — print YAML, redirect to the 0600 path
node packages/wecom/dist/main.js    --generate-registration > deploy/synapse/registration-wecom.yaml
node packages/dingtalk/dist/main.js --generate-registration > deploy/synapse/registration-dingtalk.yaml
chmod 0600 deploy/synapse/registration-*.yaml
```

These mint random `as_token`/`hs_token` and reserve the users + control-room alias
namespaces. They are **gitignored** — never commit them.

### 6.4 Wire the registrations into Synapse

Add all three to `app_service_config_files:` in Synapse's `homeserver.yaml`, then
restart Synapse (§7.4). Full detail + namespace table:
[`deployment-ops.md` — Synapse wiring (Part E)](operation/deployment-ops.md#synapse-homeserveryaml-wiring-part-e).

```yaml
app_service_config_files:
  - /home/robot/matrix-china-im/deploy/synapse/registration-wechat.yaml
  - /home/robot/matrix-china-im/deploy/synapse/registration-wecom.yaml
  - /home/robot/matrix-china-im/deploy/synapse/registration-dingtalk.yaml
```

### 6.5 Deploy as systemd services

**systemd is the recommended and only supported path.** The repo ships
**user-scope** units (`deploy/systemd/*.service`, `WantedBy=default.target`), which
need `loginctl enable-linger` to survive SSH disconnect and start at boot:

```bash
mkdir -p ~/.config/systemd/user
cp ~/matrix-china-im/deploy/systemd/*.service \
   ~/matrix-china-im/deploy/systemd/im-bridges.target \
   ~/.config/systemd/user/
systemctl --user daemon-reload
loginctl enable-linger "$USER"
```

For a **headless server** (boot with no logged-in user), convert each unit to the
**system** scope (`/etc/systemd/system/`, `User=matrix-china`,
`WantedBy=multi-user.target`) — full checklist in
[`deployment-ops.md` — Converting to a system service](operation/deployment-ops.md#converting-to-a-system-service-boot-at-multi-user).

Units installed: `im-bridges.target` (convenience group), `wechat-bridge.service`,
`wecom-bridge.service`, `dingtalk-bridge.service`. Start/stop/status in §7.

### 6.6 Verify the bridges

```bash
curl -s http://127.0.0.1:9002/health     # WeCom  (and :9001 WeChat, :9003 DingTalk)
curl -s http://127.0.0.1:9002/metrics     # Prometheus text (loopback only)
```

`/health` returns `200` ok / `503` degraded|stalled. The WeChat bridge with
`ALLOW_PERSONAL_WECHAT=false` reports the honest **gated** posture (receiver up,
personal-WeChat adapter not connected). Then run the live checklists in
[`smoke/`](smoke/).

### 6.7 Uninstall

```bash
# Stop + disable the units (see §7 for the stop commands), then remove them:
rm -f ~/.config/systemd/user/{wechat,wecom,dingtalk}-bridge.service \
      ~/.config/systemd/user/im-bridges.target
systemctl --user daemon-reload

# Remove the Synapse wiring: delete the three lines from app_service_config_files
#   in homeserver.yaml, then restart Synapse (§7.4).

# Optional: remove build artifacts, secrets, and registrations (DESTRUCTIVE).
# Back up any SQLite mapping DB first (deployment-ops.md I.7) before deleting state.
rm -rf ~/matrix-china-im/target ~/matrix-china-im/packages/*/dist
rm -f  ~/matrix-china-im/deploy/env/*.env
rm -f  ~/matrix-china-im/deploy/synapse/registration-*.yaml
```

---

## 7. Service lifecycle and logs

All start/stop/restart/status and journal commands in one place. Two **scopes**:
**system** services use `sudo systemctl …` and `sudo journalctl …`; **user**
services use `systemctl --user …` and `journalctl --user …` (and require
`loginctl enable-linger "$USER"` to survive logout / start at boot).

| Component | Scope | Unit | Enabled by |
|---|---|---|---|
| PostgreSQL | system | `postgresql.service` (+ `postgresql@<ver>-main`) | package |
| Caddy | system | `caddy.service` | package |
| Synapse (Option A) | system | `matrix-synapse.service` | package |
| Synapse (Option B) | user | `matrix-synapse.service` (or `dsh-synapse.service`) | you (§4.2) |
| Element Web (optional standalone) | system | `element-web.service` | you (§5.4) |
| Bridges | user | `im-bridges.target`, `{wechat,wecom,dingtalk}-bridge.service` | you (§6.5) |

### 7.1 System-scope services (PostgreSQL, Caddy, Synapse-A, Element Web)

```bash
sudo systemctl enable --now <unit>     # start now + on boot
sudo systemctl start    <unit>
sudo systemctl restart  <unit>
sudo systemctl stop     <unit>
sudo systemctl status   <unit>
sudo systemctl disable  <unit>         # stop on boot
```

### 7.2 User-scope services (Synapse-B, the bridges)

```bash
loginctl enable-linger "$USER"         # once: survive logout + start at boot
systemctl --user enable --now im-bridges.target    # all three bridges
systemctl --user start   wecom-bridge.service      # or a single bridge
systemctl --user restart wecom-bridge.service
systemctl --user stop    im-bridges.target
systemctl --user status  wecom-bridge
```

> **Bridges:** `systemctl --user stop` is a **no-op for hand-started processes.**
> Use the identity-gated sweeper as the reliable backstop
> ([`deployment-ops.md` I.5](operation/deployment-ops.md#i5-safe-stop-stopsh)):
>
> ```bash
> deploy/scripts/stop.sh --dry-run     # preview
> deploy/scripts/stop.sh               # PID-file identity stop, then port sweep
> ```

### 7.3 Journal logs (any service)

```bash
# System scope:
sudo journalctl -u <unit> -f                     # follow
sudo journalctl -u <unit> --since "10 min ago"
sudo journalctl -u <unit> -p err                 # errors only
# User scope:
journalctl --user -u wecom-bridge -f
journalctl --user -u dingtalk-bridge --since "10 min ago"
# Reclaim disk (journald rotation - deployment-ops.md I.8):
sudo journalctl --vacuum-size=500M
journalctl --user --vacuum-size=500M
```

Bridge logs are structured NDJSON with secrets redacted at the logger boundary (I.3).

### 7.4 Component-specific reload/restart notes

- **Caddy:** after editing `/etc/caddy/Caddyfile`, run
  `sudo caddy validate --config /etc/caddy/Caddyfile` then `sudo systemctl reload caddy`
  (graceful, zero-downtime; `restart` also works but drops connections).
- **Synapse:** **restart** after any `homeserver.yaml` change
  (`sudo systemctl restart matrix-synapse`, or `systemctl --user restart matrix-synapse`).
  Appservice registration is idempotent (PUT-by-id), so a restart never wedges a bridge.
- **PostgreSQL:** prefer `sudo pg_ctlcluster <ver> main restart` for cluster-level
  control; `sudo systemctl restart postgresql` restarts all clusters.
- **Bridges:** see the `stop.sh` backstop in §7.2; the WeChat bridge flushes its
  custody journal/outbox on `SIGTERM` within `STOP_GRACE_SEC` before any `SIGKILL`.

---

## 8. Full-stack start order

Start **bottom-up**, stop **top-down**:

1. **PostgreSQL** (§2) → `sudo systemctl enable --now postgresql`
2. **Synapse** (§4) → `sudo systemctl enable --now matrix-synapse` (or the `--user` unit)
3. **Caddy** (§3, optional) → `sudo systemctl enable --now caddy`
4. **Bridges** (§6) → `systemctl --user enable --now im-bridges.target`
5. **Element Web** (§5) → open the client, sign in, join the control room

Verify each layer before the next:
`curl http://127.0.0.1:8008/_matrix/client/versions` → bridge `/health` → a live
[`smoke/`](smoke/) checklist.

---

## 9. Troubleshooting

- **Bridge `/health` shows `synapse:false`** — Synapse down, wrong
  `HOMESERVER_URL`, or a token mismatch between `*.env` and the registration.
- **`ffmpeg:false`** — `sudo apt-get install -y ffmpeg`; ensure it is on the service
  user's `PATH` ([`deployment-ops.md` I.4](operation/deployment-ops.md#i4-runtime-dependencies-ffmpeg)).
- **No control-room events reach the bridge** — the registration must reserve the
  control-room **alias** namespace, and `CONTROL_ROOM_IDS`/`CONTROL_ROOM_ADMINS`
  must be set ([`deployment-ops.md` — Control room](operation/deployment-ops.md#control-room-i11)).
- **Config errors exit `78` (`EX_CONFIG`)** — the bridges fail closed;
  `RestartPreventExitStatus=78` stops the crash-loop. Fix the env and restart.
- **Timestamp-skew rejects** — install/enable `chrony` and confirm the clock.
- **Element Web cannot reach Synapse (browser)** — mixed content: an HTTPS Element
  page needs an HTTPS homeserver (put Caddy in front, §3), or serve both over HTTP
  on localhost for a lab.

For deeper operator topics (secrets, backup/restore/upgrade, metrics, log rotation,
safe-stop internals) see [`deployment-ops.md`](operation/deployment-ops.md).
