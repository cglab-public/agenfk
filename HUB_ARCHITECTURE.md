# Hub Architecture

This document is the **single reference** for the AgEnFK Hub — what it does,
how it talks to the fleet, how to run it, and what the current functionality
is. It is intentionally not an update log; if a feature is described here, it
is part of the hub today.

For the framework as a whole see `AFK_ARCHITECTURE.md`. For the lifecycle the
hub helps enforce, see `SDLC.md`.

---

## 1. Purpose and shape

The hub is a single Node/Express service backed by SQLite (default) or
Postgres (optional). It owns four concerns:

1. **Ingest** — receives append-only activity events from every installation.
2. **Query** — admin/dashboard read APIs over those events (timeline,
   histogram, rollups, recent events, per-user views).
3. **Govern** — central definitions for workflows (flows) and admin-issued
   fleet upgrade directives, plus identity & access for human admins.
4. **Distribute** — exposes the canonical "this is the active flow for your
   project" and "is there a pending upgrade for you" answers that each fleet
   installation polls.

A single hub serves one or more *organisations*. Every row in every table is
keyed by `org_id`. Every API session, every API key, and every event carries
`orgId`; the server refuses any cross-org read or write.

### Process layout

```
       per-developer machine                                    corp hub
┌─────────────────────────────────────┐               ┌──────────────────────────┐
│  agenfk CLI / MCP / IDE plugin      │               │                          │
│         │                           │               │     /v1/events           │
│         ▼                           │  HTTPS POST   │     /v1/ping             │
│  agenfk server  ───── HubClient ───►│──────────────►│     /v1/upgrade-directive│
│  (writes outbox to local sqlite)    │  HTTPS GET    │     /v1/flows/active     │
│         ▲                           │◄──────────────│                          │
│         │                           │               │     /v1/admin/*          │
│  flusher / flowSync / upgradeSync   │               │     /auth/*              │
│  (background loops)                 │               │     /healthz             │
└─────────────────────────────────────┘               └──────────────────────────┘
```

The hub never reaches into the fleet — the fleet always *pulls*. This keeps
firewalls one-directional and removes the need to address individual
installations from the hub.

---

## 2. Running the hub

### 2.1 npx (single-tenant tryout)

```bash
export AGENFK_HUB_SECRET_KEY="$(openssl rand -hex 32)"
export AGENFK_HUB_SESSION_SECRET="$(openssl rand -hex 32)"
export AGENFK_HUB_INITIAL_ADMIN_EMAIL=you@example.com
export AGENFK_HUB_INITIAL_ADMIN_PASSWORD=changeme123
npx --package github:cglab-public/agenfk agenfk-hub
```

Add `--beta` to pull the latest pre-release. Open `http://localhost:4000/`.

### 2.2 Docker

The build context must be the **monorepo root**, not `packages/hub`, so the
workspace deps resolve:

```bash
docker build -t agenfk-hub:latest -f packages/hub/Dockerfile .
docker run --rm -p 4000:4000 \
  -e AGENFK_HUB_SECRET_KEY="$(openssl rand -hex 32)" \
  -e AGENFK_HUB_SESSION_SECRET="$(openssl rand -hex 32)" \
  -e AGENFK_HUB_INITIAL_ADMIN_EMAIL=you@acme.com \
  -e AGENFK_HUB_INITIAL_ADMIN_PASSWORD='changeme123' \
  -v agenfk-hub-data:/data \
  agenfk-hub:latest
```

Or via compose:

```bash
cp packages/hub/.env.example packages/hub/.env
# edit packages/hub/.env — at minimum AGENFK_HUB_SECRET_KEY and AGENFK_HUB_SESSION_SECRET
docker compose -f packages/hub/docker-compose.yml up -d
```

The compose file mounts a named `hub-data` volume at `/data`.

### 2.3 Releases — global vs hub-only

The hub ships through two independent release paths:

- **Global releases** (`v*` tags, `release.yml`): the framework tarball
  (`agenfk-dist.tar.gz`) includes the hub — every framework release is also a
  hub release.
- **Hub-only releases** (`hub-v*` tags, `hub-image.yml`): for shipping the hub
  *between* framework releases. Pushing a `hub-v*` tag builds + pushes the
  GHCR Docker image (`ghcr.io/<owner>/<repo>/agenfk-hub:<tag>` + `:latest`)
  and creates a GitHub Release carrying `agenfk-hub-dist.tar.gz` (packaged by
  `scripts/package-hub-dist.mjs`: hub + hub-ui + core dists and the root
  manifests — no framework surfaces) for non-Docker deployments.

Cut a hub-only release with the repo-private `/agenfk-release-hub` command
(`.claude/commands/agenfk-release-hub.md`): it bumps `packages/hub/package.json`
only, tags `hub-v<version>`, and pushes; CI does the rest. The `hub-v*` and
`v*` tag namespaces never collide.

### 2.4 Production posture

- Run **behind TLS** (nginx, Caddy, an LB) and set `NODE_ENV=production` so
  session cookies are flagged `Secure`.
- The image runs as the non-root user `agenfk` (uid > 1000). Mount your data
  volume with appropriate ownership or rely on the image's `chown -R`.
- `HEALTHCHECK` pings `/healthz` every 30s; orchestrators (Kubernetes, ECS,
  Nomad, Swarm) will restart unhealthy containers.
- `tini` is the entrypoint, so `SIGTERM` from the orchestrator reaches Node
  directly and graceful shutdown works.
- Back up the contents of `/data` (`hub.sqlite`, `-wal`, `-shm`) on the same
  cadence as any other system-of-record.

### 2.5 Port autoselection

The hub binds to `AGENFK_HUB_PORT` (default `4000`) and the local fleet
server binds to `AGENFK_PORT` (default `3000`). The fleet server picks the
**first free port at-or-after** its requested value, then writes the bound
port to `~/.agenfk/server-port`. Any tooling that needs to reach the local
server (the UI, CLI, install script) reads that file rather than assuming
`3000`. This makes side-by-side installs and corp-hub-co-located dev safe.

### 2.6 Configuration

| Variable | Required | Purpose |
|---|---|---|
| `AGENFK_HUB_SECRET_KEY` | yes | 32-byte AES-256-GCM key (64 hex / 44 base64) for OIDC client-secret encryption. |
| `AGENFK_HUB_SESSION_SECRET` | yes | HMAC key for session cookies. |
| `AGENFK_HUB_PORT` | no | Listen port (default `4000`). |
| `AGENFK_HUB_DB` | no | `sqlite` (default) or `postgres`. |
| `AGENFK_HUB_DB_PATH` | no | SQLite file path (Docker default `/data/hub.sqlite`). |
| `AGENFK_HUB_PG_URL` | when `AGENFK_HUB_DB=postgres` | `pg`-driver DSN. |
| `AGENFK_HUB_ORG_ID` | no | Default org for single-tenant deployments (`default`). |
| `AGENFK_HUB_PUBLIC_URL` | no | The hub's canonical origin (e.g. `https://hub.example.com`), used for every URL the hub hands to others: invite join commands, the device-code link, `hubUrl`, a federation child's parent URL. Unset: the origin each request arrived on (the `Host` header plus the protocol from a trusted proxy). OAuth callbacks do **not** use it - they return to the host the user is browsing. `X-Forwarded-Host` is never read; if your proxy rewrites `Host`, set this. Anything but an http(s) URL is refused at boot. |
| `AGENFK_HUB_INITIAL_ADMIN_EMAIL` / `_PASSWORD` | no | Bootstraps the first admin without the `/setup` wizard. |
| `AGENFK_HUB_UI_DIR` | no | Override for the SPA bundle path (auto-detected). |
| `AGENFK_HUB_LIVE_INSTALL_WINDOW_HOURS` | no | How recently an installation must have reported to block an identity merge (default `48`). A machine dormant longer stops blocking; the alias the merge records is what prevents it resurrecting the key. |
| `AGENFK_HUB_ENTRA_ASSERTION` | no | Set to `aws-sts` to exchange the Entra sign-in code with an AWS STS web identity token (`sts:GetWebIdentityToken`, audience `api://AzureADTokenExchange`, RS256, 60 s) instead of the client secret. Off by default. Needs `sts:GetWebIdentityToken` on the hub's IAM role, IAM outbound web identity federation on in the account, and a federated credential on the Entra app matching the role ARN. A stored client secret stays the one retry when STS fails or Entra answers `invalid_client`; Admin → Sign-in warns when sign-ins fall back to it. |
| `AGENFK_HUB_ALLOW_PRIVATE_PARENT` | no | Set to `1` to let this hub enrol with a parent on a private or loopback address. Off by default — see §2.7. |
| `AGENFK_HUB_TRUST_PROXY` | no | How many reverse proxies stand in front of the hub (default `1`: an ALB, nginx or Caddy), `0` when the hub is exposed directly, or a list of proxy addresses/CIDRs. Decides which `X-Forwarded-For` hop is the client, and so every per-client rate limit. A proxy appends the address it saw, so with the wrong value a client can pick its own bucket; `true` (trust every hop), more than 5 hops, and list items that are not addresses/CIDRs are refused at boot. Assumes the proxy APPENDS to `X-Forwarded-For` - an ALB's default (`routing.http.xff_header_processing.mode=append`); with `preserve` the client-written value comes through and limits are spoofable again. |
| `AGENFK_HUB_FORCE_PASSWORD_LOGIN` | no | Break-glass. `1` accepts email + password sign-in (and shows the form) even while Admin → Sign-in has it switched off, so an operator can get back in after SSO breaks (a wrong secret, a revoked app, an IdP outage). Passwords are still checked. Any other value is off. The hub logs a warning on every boot while it is set: sign in, repair the sign-in settings, then unset it and restart. |
| `AGENFK_HUB_RESET_ADMIN_EMAIL` | no | Admin recovery for a hub whose admins all sign in by SSO (no password, so the break-glass above has nothing to check). Set it to an active admin's email and restart: boot logs a one-time recovery token for that admin (works once, for an hour; only its hash is stored; a later boot clears only expired tokens, so a restart or a second instance does not withdraw it). Open the hub at `/recover`, paste the token with a new password: that admin is signed in, whatever Admin → Sign-in says, and lands on Admin → Sign-in to repair it. An email that is not an active admin mints nothing and logs a warning. Unset it and restart once you are back in. |

For staging deployments, secrets typically live in AWS Secrets Manager (or
equivalent) under `agenfk-hub-<env>/{pg-url,hub-secret-key,hub-session-secret}`
and project into the task as env vars.

### 2.7 Group mode (federation)

A hub can enrol with another hub, becoming a **child**; the other is the
**parent**. For what that relationship actually means — what a parent can and
cannot see or do — read the Hub Federation section of `AFK_ARCHITECTURE.md`
first. This section is only what an operator has to set.

**The short version: almost nothing.** Neither role needs configuration that
the other does not already have.

- **A standalone hub needs nothing.** The federation worker starts
  unconditionally and every tick is a no-op without a binding, so a hub that
  never joins a group pays one cheap query a minute. There is no flag to turn
  it off because there is nothing to turn off.
- **A parent needs nothing beyond being reachable** by its children, which is
  the same requirement it already has for its own fleet. One caveat: the invite
  it hands out embeds a URL derived from the request's forwarded headers, NOT
  from `AGENFK_HUB_PUBLIC_URL` — that variable does not feed this path, however
  reasonable it looks. See the proxy note below.
- **A child needs no inbound anything.** Every federation call is made BY the
  child: it polls, it delivers, it reports. No ingress rule, no public URL, no
  open port. A hub behind a firewall can join a group as long as it can reach
  out. What it may need is the flag below, and possibly trust for the parent's
  certificate.

**Enrolment is deliberately not configuration.** An admin pastes the parent's
URL and a single-use invite token into the UI, and the resulting credential is
stored encrypted under `AGENFK_HUB_SECRET_KEY`. Putting a parent URL or a token
in the environment would mean a credential in a process listing and a
relationship no one approved, and it would make joining a redeploy rather than
a decision.

| Variable | Who sets it | Why |
|---|---|---|
| `AGENFK_HUB_ALLOW_PRIVATE_PARENT` | a child, rarely | Permits enrolling with a parent whose URL resolves to a private or loopback address. |

`AGENFK_HUB_ALLOW_PRIVATE_PARENT=1` exists because a parent hub on a corporate
network is a legitimate deployment, and without it the join is refused. It is
off by default because the check it disables is the one that stops an admin
being talked into pointing their hub at an address inside their own perimeter —
the blocked set is loopback, RFC1918, link-local (including cloud metadata at
`169.254.*`) and `.local`/`.internal`. Turn it on when your parent genuinely is
on that network, and leave it off otherwise.

It must be exactly `1`. `true`, `yes` and `TRUE` are all off, which is
deliberate for a flag that relaxes an SSRF guard.

**If the parent's certificate is not publicly trusted** — a private CA, or a
TLS-inspecting proxy, both common on exactly the networks this flag is for —
the join and every later tick fail on certificate validation. Node ignores the
OS trust store, so point `NODE_EXTRA_CA_CERTS` at the CA bundle in the
container. `HTTPS_PROXY` / `NO_PROXY` are honoured the same way. This failure is
quiet: the hub keeps serving its own people and only logs `[FEDERATION] tick
failed:` once a minute.

**Rotating `AGENFK_HUB_SECRET_KEY` breaks an existing group membership.** The
parent credential is encrypted under it, so after a rotation the binding cannot
be read: forwarding stops, the tick fails every minute, and the admin page
reports the binding as unreadable rather than pretending the hub has no parent.
That is the one environment variable that can quietly end a relationship, and
re-joining needs a fresh invite.

Two things that look like configuration and are not:

- **The federation tick interval** (60s) is a constant, not an environment
  variable. It is injectable in tests, which is how the standalone guarantee is
  exercised against a parent that hangs, but it is not an operator knob: a
  shorter interval buys nothing a parent notices and a longer one silently
  delays every rollout.
- **The outbox ceiling** (50,000 rows) is likewise fixed. Worth knowing rather
  than tuning: a child whose parent is unreachable keeps what it could not send,
  and past the ceiling trims the OLDEST rows first.

**Reverse proxies matter slightly more in group mode.** The invite URL a parent
hands out is built from `X-Forwarded-Proto` and `X-Forwarded-Host` (the host
falling back to `Host`, the scheme to whether the connection was TLS), and a
child's default name on the roster is that host. A proxy that does not set them
gives you whatever the upstream sees — `hub:4000`, a container hostname, an IP
and port — which is both unhelpful and prone to collide between siblings. Set
the headers, or name the child explicitly when joining, which the join form
allows.

**On a multi-org hub, dispatched flows land in `AGENFK_HUB_ORG_ID` only.** The
federation worker is wired to the default org, so a child hosting several orgs
receives its parent's flows into that one. Worth knowing before assuming group
mode is org-agnostic.

**The image needs no federation-specific changes.** `packages/hub/Dockerfile`
already carries everything both roles use; the only variable above is an
ordinary `-e` flag on the container.

**Telling whether a group is healthy.** There is no dashboard for this yet, so
the signals are: `GET /v1/admin/federation` on the child, which reports the
binding state, whether it is readable, and the outbox depth — a depth that only
grows is the symptom to watch; and the hub log, which prints `[FEDERATION] tick
failed:` for a parent it cannot reach, `tick threw:` for a bug, and `parent
rejected our credential` when the parent has detached this hub. On the parent,
a child's last-seen and hub version are on the child-hubs page.

---

## 3. Storage

The hub speaks one schema with two backends:

- **SQLite** (default). `better-sqlite3`-compatible, WAL mode, single-file
  database at `AGENFK_HUB_DB_PATH`. Suited for small-to-mid orgs running one
  hub instance.
- **Postgres** (`AGENFK_HUB_DB=postgres`, DSN in `AGENFK_HUB_PG_URL`). For
  multi-instance deployments and standard ops tooling. Same schema, same
  application code; a small dialect translator rewrites `?` placeholders into
  `$1, $2, …` and adapts the few SQLite-isms.

Schema bootstrap and column-add migrations run on every boot
(`CREATE TABLE IF NOT EXISTS …`, then per-table `ALTER TABLE … ADD COLUMN`
guarded by `information_schema` / `PRAGMA table_info`). Migrations are
idempotent and forward-only. The hub user needs only `CREATE`, `SELECT`,
`INSERT`, `UPDATE`, `DELETE`, and `ALTER` on its own database. No superuser,
no extensions required.

### Core tables

| Table | What it holds |
|---|---|
| `orgs` | One row per organisation. |
| `users` | Hub admins/viewers (per org). Login + role. |
| `auth_config` | Per-org toggles for password / Google / Entra, OIDC client id+secret (encrypted), email allowlist. |
| `api_keys` | Per-installation tokens. Hashed; never stored plain. Bound to an `installation_id` after the magic-link flow. |
| `installations` | One row per fleet machine that has ever spoken to the hub. Carries `agenfk_version` + `_updated_at` (the **running version**, see §5.4). |
| `events` | Append-only activity log. PK `event_id` is supplied by the client (UUID), so re-delivery is idempotent. Each row also carries the `reporting_version` that delivered it (the `X-Agenfk-Version` header — see §5.5). |
| `rollups_daily` | Pre-aggregated counts used by the dashboard's histogram. |
| `flows` + `flow_assignments` | Hub-owned flow definitions and their org/project bindings. |
| `upgrade_directives` + `upgrade_directive_targets` | Admin-issued fleet upgrades and their per-installation rollout state, including `result_version` (on-disk after the upgrade). |
| `device_codes`, `used_invites` | Onboarding ceremonies (device-code login, magic-link invites). |

### Idempotency

The ingest path uses `INSERT OR IGNORE` on `events.event_id`, so the client
can safely retry a batch after a network blip — duplicates land as `skipped`
in the response and never double-count. Per-batch metadata (the version
header, fleet-upgrade transitions) is applied **outside** the per-event
duplicate gate, so a retry of an already-ingested batch still keeps the
installation row fresh.

### Choosing a backend

For most orgs SQLite is enough. Move to Postgres when you need multiple hub
instances, cross-AZ HA, point-in-time recovery, or fleet-wide audit tooling.
Common production paths:

- **AWS** — RDS for PostgreSQL or Aurora PostgreSQL.
- **GCP** — Cloud SQL or AlloyDB.
- **Azure** — Azure Database for PostgreSQL Flexible Server.
- **Self-hosted** — any PostgreSQL ≥ 13 reachable on `AGENFK_HUB_PG_URL`.

The hub deliberately does **not** ship a compose Postgres service: production
Postgres is a database operator's call. Migrating an existing SQLite hub to
Postgres is not built in — treat SQLite as the single-tenant on-ramp.

---

## 4. Authentication

Two distinct realms share `auth_config`:

### 4.1 Human admins → cookie sessions

- **Email + password** (`createPasswordUser` in `auth/password.ts`). bcrypt
  hash. The first user created via `/setup/initial-admin` (or via
  `AGENFK_HUB_INITIAL_ADMIN_*` env vars) bootstraps the org as `role=admin`.
- **Google OIDC** at `/auth/google/{start,callback}` — uses
  `auth_config.google_*` encrypted client secret and the org's
  `email_allowlist`.
- **Microsoft Entra (Azure AD) OIDC** at `/auth/entra/{start,callback}` —
  same shape, with tenant id.
- **Sessions**: HMAC-signed cookie (`SESSION_COOKIE`) created by
  `signSession` with `sessionSecret`. `requireSession` and `requireAdmin`
  middleware enforce presence + role on the relevant routes.
- **Device-code flow** at `POST /auth/device/{start,poll,approve}` lets the
  CLI obtain a session via an admin-approved code shown in the terminal.

#### Invite-required SSO

A successful Google or Entra OIDC handshake **does not auto-create a hub
user** — even if the email passes the allowlist. The IdP only proves "this
person controls this email"; an admin must have already invited that email
into the hub. `findInvitedSsoUser` (in `auth/oauth.ts`) looks the user up
by `(provider, provider_subject)` first, then by email; if neither matches
an existing row, the callback returns 403 *"Account not invited — ask your
admin to invite you first"* without setting a session.

Admins invite users from **Admin → Users → Invite user**. The form has an
**Auth method** toggle:

- **Password** — admin sets an initial password. The user can sign in with
  email + password, or later via SSO using the same email (the email-match
  upgrade flips `provider` from `password` to `google`/`entra` in place,
  preserving the row id and role; password sign-in is then locked out for
  that user because `/auth/login` rejects when `provider !== 'password'`).
- **SSO only** — no password is collected. The row is inserted with
  `password_hash = NULL` so password login is permanently impossible
  (`/auth/login` rejects on `!user.password_hash`). The user must sign in
  via Google/Entra; first SSO sign-in upgrades the row in place.

The email allowlist (`auth_config.email_allowlist`) still runs as a second
gate before the user lookup, so an admin who accidentally invites an
out-of-scope email cannot let that user in. New SSO sign-ins default to
`role=viewer` only via the *invite* — there is no implicit role.

### 4.1a Human admins on the command line → admin CLI tokens

`agenfk hub admin login` (CGLAB-702) gives a person's terminal the same
session the board's cookie carries, through a device flow:

- `POST /hub/admin-device/start` (no auth) returns a code and
  `/connect?code=…&kind=admin`. A signed-in admin approves it on the board
  (`POST /hub/admin-device/approve`); a CLI session may not approve one, so a
  token cannot renew itself.
- `POST /hub/admin-device/poll` hands the token over once. It is minted by the
  poll that claims the approved grant (`consumed_at`), never held in memory, so
  any hub process can answer; `admin_cli_tokens.grant_code` is UNIQUE, so one
  grant never yields two tokens.
- The token is `agka_<64-hex>`, stored as a SHA-256 hash, valid 12 hours.
  `requireSession` accepts it as `Authorization: Bearer` when no cookie is sent
  and runs the same per-request users-row check (role, active, org), so a
  demoted admin's CLI is a viewer's at once. Installation keys (`agk_`) and CI
  tokens are not sessions and stay refused.
- `POST /auth/logout` with the token revokes it; admins list and revoke CLI
  sessions at `/v1/admin/cli-sessions`. Changes made with it are audited with
  source `cli` and the admin's email. An org rename carries the tokens with it.

### 4.2 Installations → bearer API keys

- `agk_<64-hex>` tokens, generated by `generateApiKey()` and stored as a
  SHA-256 digest in `api_keys.token_hash`. The hub never persists the
  cleartext.
- Issued from the admin UI (or `POST /v1/admin/api-keys`) — initially
  unbound. The **magic-link** flow at `POST /hub/invite/redeem` binds the
  token to the calling machine's `installation_id`, `os_user`, `git_name`,
  `git_email` so the hub can recognise it on subsequent calls.
- Magic-link invites: admins generate one or more invites from
  **Admin → API keys → Generate invite** (the button keeps producing fresh
  cards, each with its own copy/dismiss controls). The response includes
  the public hub URL, so the rendered command is fully self-contained:
  `agenfk hub join <hubUrl> <inviteToken>`. Recipients paste it as-is — no
  `AGENFK_HUB_URL` or pre-existing `~/.agenfk/hub.json` required. The
  legacy single-arg form `agenfk hub join <inviteToken>` still works when
  the receiver already has a hub config or sets `AGENFK_HUB_URL`.
- The client sends `Authorization: Bearer <token>` plus
  `X-Installation-Id: <uuid>` and `X-Agenfk-Version: <semver>` on every
  request. `requireApiKey` middleware looks the token up by hash, attaches
  `req.hubApiKey = { orgId, tokenHash, installationId, userId, memberEmail }`,
  and rejects revoked, expired (`code: 'token_expired'`), inactive-member, or
  unknown tokens.
- **Self-enrollment (INFRA-463, Phase 2)**: when `auth_config.join_mode = 'auto'`,
  any active signed-in member can approve their own machine without an admin.
  `agenfk hub login` starts a `127.0.0.1` loopback listener with PKCE (`S256`) by
  default, opens `/connect?mode=loopback&...` (preserving the return path across
  Entra or Google SSO), and exchanges the single-use code at
  `POST /hub/enroll/exchange` after approval at `POST /hub/enroll/authorize`.
  Headless or `--device`/`--no-open` sessions fall back to `/hub/device/{start,approve,poll}`.
  With join mode off, `/auth/providers` answers `loopbackEnroll: false` and the
  login uses a device code, whose link an admin can approve from any browser; that
  key has no owner and no expiry. Approval records who approved (`approved_by`);
  the key is minted by the one poll that claims it (`consumed_at`), so any hub
  process can answer. A key owned by a non-admin member cannot claim a
  repository's first verify command (`code: 'admin_required'`), which other
  machines would run.
  Self-enrolled keys are bound to `(installation_id, user_id)` with
  `expires_at` governed by `auth_config.self_enroll_ttl_days` (default 30 days),
  revoked automatically if the member is deactivated or deleted. At ingest,
  member-bound keys set `user_key` from the member's verified email. A
  different git email goes into `user_key_aliases` (at most 5 per member) only
  when the member's own installations already hold events keyed by it from
  before enrollment, and no other installation or person has used it; a
  matching domain is not enough.
- **A refused sign-in stops the CLI.** When the hub answers 401 with
  `token_expired`, `token_invalid` or `member_inactive`, the local server
  remembers it and every `agenfk` command prints `Unauthenticated: …` on stderr
  and exits 4 before doing anything. `hub`, `up`, `down`, `restart`, `upgrade`
  and the other install commands still run. Events stay queued and are sent after
  the next `agenfk hub login`. An unreachable hub, or a proxy's own 401, stops
  nothing.

Issuing a token to a developer:

```
Sign in as admin → Admin → API keys → Issue
# copy the agk_… (shown once)
```

Then on each fleet machine:

```bash
agenfk hub login --url https://hub.acme.com --token agk_… --org default
```

`agenfk hub status` and `agenfk hub flush` inspect and force the local
outbox.

---

## 5. Client → Hub: ingest

Code: `packages/server/src/hub/{hubClient,flusher,types,identity}.ts`.

### 5.1 Configuration discovery

`loadHubConfig()` tries env vars first, then `~/.agenfk/hub.json`:

```json
{
  "url":   "https://hub.example.com",
  "token": "agk_…",
  "orgId": "acme"
}
```

If any of `AGENFK_HUB_URL`, `AGENFK_HUB_TOKEN`, `AGENFK_HUB_ORG` is missing
and the file is absent, the client runs in **disabled** mode — `recordEvent`
is a no-op. The server keeps working without a hub.

### 5.2 Local outbox

Every interesting state change calls `HubClient.recordEvent({ type, payload,
projectId?, itemId?, itemTitle?, externalId?, remoteUrl? })`. The client
synthesises a `HubEvent`:

```ts
{
  eventId:        randomUUID(),       // idempotency key
  installationId,                     // bound at boot
  orgId,                              // from hub config
  occurredAt:     new Date().toISOString(),
  actor:          { osUser, gitName, gitEmail, cwd },
  projectId, itemId, itemType, itemTitle, externalId, remoteUrl,
  type, payload,
}
```

…and writes it to the **outbox table** in the local SQLite. That call is the
*only* synchronous work the request path does — there is no inline HTTP
call. If the hub is down, the request still succeeds; the event queues
locally.

`resolveActor(cwd)` reads `git config user.name/.email` for the project the
action happened in, falling back to OS user. This is what ties events back
to humans in the dashboard.

### 5.3 Flusher

`Flusher` runs a background timer every `intervalMs` (30 s by default):

1. `hubOutboxPeekDeliverable(batchSize, orgId)` — up to 500 rows that
   carry *this installation's* org stamp (see §5.6; rows stamped for
   another org never enter a batch, and never starve the ones behind
   them).
2. `POST /v1/events` with `{ events }` and these headers:

   ```
   Authorization:    Bearer <token>
   X-Installation-Id: <uuid>
   X-Agenfk-Version:  <semver>
   Content-Type:     application/json
   ```
3. On `2xx`: delete the rows, clear `lastError`, reset backoff — except
   that a cycle which *refused* events (§5.6) keeps `lastError` set, and
   a cycle with nothing deliverable clears a historical `lastError` (a
   no-op is not a failed attempt).
4. On `5xx` / network: increment `attempts`, set
   `nextEligibleAt = now + min(MAX_BACKOFF, intervalMs * 2^attempts)`.
   Capped at 5 min.
5. On `4xx`: increment attempts. After five consecutive 4xx responses the
   flusher **halts** (`status.halted = true`). The dashboard surfaces this
   as a "halted-flusher" banner so the admin can rotate the api_key.

`flush()` collapses overlapping ticks (`inflight` promise), so a slow
round-trip plus a fast timer never queues two batches.

`flushNow(timeoutMs)` is a synchronous primitive used by `upgradeSync` to
make sure the `fleet:upgrade:started` event lands on the hub *before* the
running process hands control to a CLI that may kill it.

### 5.4 `installations.agenfk_version` — the running version

The flusher resolves its `CURRENT_VERSION` once at module load (from
`packages/server/package.json`) and bakes it into the axios default headers.
Every batch carries that value as `X-Agenfk-Version`.

The hub validates the header against a strict semver allowlist and stamps
it onto the installation row **once per batch** (outside the per-event
duplicate gate, so an outbox replay of already-ingested events still keeps
the row fresh):

```sql
UPDATE installations
   SET agenfk_version = :header,
       agenfk_version_updated_at = now
 WHERE id = :installationId AND org_id = :orgId
```

This means `installations.agenfk_version` is the version of the **module
currently loaded in memory** on the fleet process, not the version on disk.
The two diverge when an upgrade lands new files but the process doesn't
restart — and that divergence is *information*, not a bug to paper over.
On-disk truth lives separately on `upgrade_directive_targets.result_version`
(§7.4). Surfacing both lets admins see "the upgrade landed, but a process
is stuck on the old code" at a glance.

### 5.5 `events.reporting_version` — per-event observability

Each event row also stores the `X-Agenfk-Version` header that delivered it
(or `NULL` if absent/malformed) in `events.reporting_version`. The Recent
Events admin view renders it as a small `v<version>` badge on every row.

This makes stuck processes visible directly in the activity stream: when
recent events are still tagged with the pre-upgrade version after a
`fleet:upgrade:succeeded`, the in-memory module did not pick up the new
code.

### 5.6 The org tenancy boundary (CGLAB-117)

Every event carries an `orgId` stamp — the **tenancy watermark**. It is
set when the event is queued (`hub login`/`join` stamp it; events queued
before any login carry the empty sentinel `''`, which boot-time stamping
adopts into the current org) and it is the boundary the hub enforces on
ingest. The invariant this section documents:

> **A→B no-leak:** an installation bound to org A can never deliver,
> move, or destroy an event stamped for any other org — and a rejected
> event is never deleted without a preserved copy.

This exists because of a real incident (31 Aug 2026): a test fixture
clobbered a live `~/.agenfk/hub.json`, the installation began flushing
another org's queued events, the hub rejected all 57 inside a `200 OK`,
and the flusher deleted them with the batch. Recovery was SQLite WAL
forensics. Every layer below closes one step of that chain.

**Hub side — per-event rejections** (`packages/hub/src/routes/events.ts`).
`POST /v1/events` answers with
`{ ingested, skipped, rejected, hiddenDropped, rejections: [{ eventId, reason }] }`.
The reason taxonomy is exactly four codes:

| reason | meaning |
| --- | --- |
| `invalid` | event failed schema validation (no usable `eventId`, bad shape) |
| `org_mismatch` | `orgId` ≠ the org the api key is bound to |
| `foreign_installation` | installation not bound to this key, or not enrolled in this org (BOLA guard) |
| `hidden_user` | installation's user is hidden from the org |

**Spoke side — the boundary is enforced before the POST, in SQL.**
`hubOutboxPeekDeliverable(limit, orgId)` selects only rows whose payload
stamp equals the configured org (or the `''` sentinel). Stale-stamped
rows *stay in the outbox* — they never enter a batch, never consume
attempts, and never starve the head of the queue. They surface as
`staleOrgDepth` in `/internal/hub/status`, `agenfk hub status`, and
`agenfk hub flush`.

**Spoke side — the deadletter file.** When a modern hub reports
rejections, the rejected rows are written to
`~/.agenfk/hub-deadletter.jsonl` (one JSON line per event:
`{ eventId, occurredAt, deadletteredAt, reason, payload }`, file mode
`0600`) *before* they leave the outbox; if that write
fails, the rows stay for retry. Nothing is ever deleted without a
preserved copy. Against an **old hub** (no `rejections` field, just
`rejected > 0`) the flusher deletes *nothing* — the batch is kept and
re-sent (hub-side `INSERT OR IGNORE` makes re-sends idempotent) with a
loud `lastError` and escalating backoff.

**`agenfk hub deadletter`** lists what was refused, grouped by org stamp
(unparseable lines are shown, never silently dropped), and
`agenfk hub deadletter discard --org X | --all` removes entries —
re-reading the file immediately before writing, writing atomically
(tmp + rename), and preserving unparseable lines on `--org` discards.
`--reason <reason...>` (alone or with `--org`) and `--unparseable` remove
exactly the lines a requeue can never move — `hidden_user`, `invalid`,
unreadable lines — without taking requeueable events with them.

**`agenfk hub deadletter requeue`** (#223) puts refused events back in
the outbox once the cause is fixed — typically after re-onboarding with
`agenfk hub join` — so the next flush sends them again **with their
original `eventId`, `occurredAt` and payload**. The hub's ingest is
`INSERT OR IGNORE` per `eventId`, so a duplicate resend is harmless, and
the events land on the days they happened.

- **Selection.** `--reason <reason...>`, `--org <orgId>`,
  `--type <type...>` and `--since <iso>` narrow it. By default every
  reason except `hidden_user` (an admin's decision, not a fault),
  `org_mismatch` and `invalid` (refused identically on resend) is
  selected. `org_mismatch` lines are only taken with `--org`: they come
  back with their stale stamp, as stale-org rows, and `hub carry-over`
  remains the only way to rewrite it. Unparseable lines, raw-string
  payloads and lines whose `eventId` differs from the payload's are never
  requeued — the outbox key must equal the payload's `eventId`, or a
  later refusal could not be matched to its row.
- **Binding check.** Before anything moves, the CLI calls `/v1/ping`,
  which reports the key's bound `installationId`. It refuses (unless
  `--force`) when the hub answers for another org, rejects the key, or
  the key is bound to another installation than this machine or than the
  one that recorded the selected events — the hub would refuse them all
  again. An unbound key, an older hub or an unreachable one only warn.
- **Order.** The local server (the outbox's only writer) runs
  `POST /internal/hub/requeue-deadletter` (verify-token gated): outbox
  insert **first**, deadletter rewrite **second**, in one synchronous
  block so the flusher's own appends cannot interleave. A failure between
  the two leaves an event in both places — never in neither — and the
  same command run again finishes the job. Events the hub refuses again
  simply go back to the deadletter; nothing retries on its own.
- **Confirmation and audit.** A dry run prints the selection (count,
  range, reasons, types, orgs, installations, what stays and why); the
  run asks `[y/N]` (`--yes` skips; a non-TTY run refuses). The real run
  moves only the `eventIds` that were confirmed — refusals appended while
  the prompt was open wait for the next run — and the route never
  defaults to a real run (`dryRun` must be given). Each run appends
  `{ at, action: 'deadletter-requeue', filters, requeued, eventIds, osUser }`
  to `~/.agenfk/hub-audit.jsonl`, plus `force: true` and the `overridden`
  binding-check findings when `--force` overrode them. An audit failure
  after a successful requeue is shouted, never swallowed.

**`agenfk hub carry-over` is the sole stamp-rewrite path.** It moves
queued events from one *named* org stamp to another:
`agenfk hub carry-over --from <orgId> --to <orgId>`. It is
deliberately heavy:

- prints a summary first (count, `occurredAt` range, event types, per
  org, descending);
- warns LOUDLY when the target is not the configured org — the events
  are then *carried but still not deliverable*;
- demands a typed confirmation of the **target** org id (`--yes` skips;
  a non-TTY run refuses rather than hanging);
- POSTs the rewrite to the local server's
  `/internal/hub/rewrite-outbox-org` (verify-token gated);
- **audits every run** to `~/.agenfk/hub-audit.jsonl`
  (`{ at, from, to, rewritten, osUser }`). An audit failure after a
  successful rewrite is shouted, never swallowed.

Nothing else rewrites an existing stamp across named orgs. `hub repoint --carry-over`
(an org *rename* — same tenancy, new id) is the only repoint variant that touches the
outbox, and it routes through the same confirm + audit sequence; plain `hub repoint`
prints the exact carry-over command and leaves the outbox untouched.

**Reporting.** `agenfk hub flush` exits `1` with a red diagnostic when
the cycle ends with `lastError` (transport failure *or* refusals — a
`200` containing rejections is an error, not a green success), prints
yellow carry-over guidance when stale rows remain, and only prints
`✓ Flush completed` when the outbox is clean. `agenfk hub status` shows
`Stale-org rows`, `Deadlettered`, and the per-org outbox breakdown.
Refusals are **sticky** (#223): `lastError` clears on the next flush,
so it cannot carry them. The deadletter file can: `/internal/hub/status`
returns a `deadletter` indicator (`count`, `actionable` — everything but
`hidden_user` —, `since` = the oldest `deadletteredAt`, per-reason
counts), `agenfk hub status` prints it as a red `Refused:` line with the
fix for the main reason (even with no hub configured or no server
reachable, from the file), the CLI pre-action banner warns while any
actionable refusal remains, and the board shows it through the public,
counts-only `GET /hub/refusals`. It clears only when the file is emptied
— by a requeue or a discard.
`hub login`/`hub join` print the same stale-org guidance after writing
config — with exact counts and ready-to-run commands — and never
auto-rewrite a non-empty foreign org. Identity gates: `login` (both
paths) and `join` refuse to persist a `hub.json` unless the URL they are
about to persist answers `/healthz` with `service=agenfk-hub` —
including the server-supplied `hubUrl` in redeem/device responses.

**Backdated events are rolled up on their own days.** The rollup timer
recomputes forward from the latest rolled-up day, so an event dated
before it — an outbox catching up after days offline, or a requeue
resending refused events — reached the totals and the PR overview but
never the per-day series. `/v1/events` now recomputes, after its
transaction, exactly the earlier days of the events it stored (not
duplicates, not refusals), for the ingesting org only
(`recomputeBackdatedDays` in `packages/hub/src/rollup.ts`). The anchor
is capped at today (UTC), so one future-dated event cannot make live
traffic pay for a recompute on every batch. A failure there only warns:
the events are stored either way.

Code: `packages/server/src/hub/flusher.ts` (boundary, deadletter,
rejection handling), `packages/server/src/hub/deadletter.ts` (requeue,
indicator), `packages/core/src/hubDeadletter.ts` (selection rules,
indicator, hints), `packages/storage-sqlite/src/index.ts`
(`hubOutboxPeekDeliverable`, `hubOutboxRewriteOrgId`,
`hubOutboxOrgSummaries`, `hubOutboxAppendMany`),
`packages/cli/src/commands/hub.ts` (carry-over, deadletter, requeue,
gates, reporting), `packages/hub/src/routes/events.ts` (rejections, ping
binding, backdated rollups). The deadletter path is
a contract between flusher and CLI (`defaultDeadletterPath()`),
drift-pinned by tests in both packages.

---

## 6. Client ← Hub: flow synchronisation

Code: `packages/server/src/hub/flowSync.ts`.

Each project on the developer's machine periodically asks the hub "what flow
should I be using?":

```
GET /v1/flows/active?projectId=<id>
Authorization: Bearer <token>
If-None-Match: "<lastEtag>"   ; if we've fetched before
```

The hub looks up `flow_assignments` for `(orgId, scope)` in this precedence:
project → org. It returns either `{ flow: <flowDoc>, hubVersion: 7 }` with
an `ETag`, or `{ flow: null }` if no assignment is bound. `304 Not Modified`
short-circuits the upsert path.

On a 200, `reconcileProjectFlow` upserts the flow into local storage with
`source = 'hub'`, sets `hubFlowId` on the row, and emits `flow:updated`.
Local REST guards refuse client-side writes to `source='hub'` flows — the
hub is authoritative. `runFlowSyncTick()` walks the locally-known projects
and calls `reconcileProjectFlow` for each, threading a per-project ETag
cache so the hub mostly sees `304`s.

Flow definitions are authored in the hub admin UI (powered by
`@agenfk/flow-editor`). Authors can install community flows from the
`registry/flows` endpoint, set per-org defaults, and assign overrides at
project scope.

The editor's three footer controls are three unrelated writes, not a pipeline,
and the hub host labels them to say so (`EDITOR_LABELS_HUB`):

| Control | Writes | Reach |
| --- | --- | --- |
| **Save & publish to org** | `POST/PUT /v1/admin/flows/:id`, `version + 1` | every installation on its next poll |
| **Set as org default** | `PUT /v1/admin/flow-assignments` (scope `org`) | installations with no more specific assignment |
| **Publish** | — | **absent in the hub admin**; the hub holds the org's registry PAT and has no publish route, so the hub's `RegistryClient` omits the optional `publishToRegistry` and the button is not rendered |

Two rules the editor now enforces, both because a control used to promise more
than it did:

- **Binding saves first.** "Set as org default" writes an assignment row for an
  id. It used to bind `flow.id` immediately, so with unsaved edits in the panel
  it assigned the version already on the server and reported success — the
  admin's edits were dropped with no error. The save now resolves before the
  bind, and a failed save means no bind.
- **One footer, gated per capability.** The two footers used to be selected by
  read-only-ness, which stranded a newly created flow (no id yet, so it took the
  read-only branch) with neither Save — which lived in the other branch — nor
  Publish, which that branch gated on `flow?.id`.

### 6.1 Per-org registry repo (CGLAB-138)

By default every org browses the public community registry
(`cglab-public/agenfk-flows`). An **admin** can point the org at an **existing**
repo of their own — Admin → Flows → Flow registry.

Code: `packages/hub/src/services/flowRegistry.ts`, routes under
`/v1/admin/registry-config` and `/v1/registry/flows`.

| Endpoint | Auth | Behaviour |
| --- | --- | --- |
| GET `/v1/admin/registry-config` | admin session | Current repo + `hasToken`. **Never returns the token.** |
| PUT `/v1/admin/registry-config` | admin session | Probe → copy → persist. `422` and **no write** if the probe fails. |
| POST `/v1/admin/registry-config/sync` | admin session | Re-run the copy (idempotent by content). |
| GET `/v1/admin/registry/flows` | admin session | Browse a registry. `?source=org` (default) \| `community`. |
| GET `/v1/registry/flows` | api_key | Proxy for a connected installation. |
| POST `/v1/registry/flows/install` | api_key | Fetch one flow file for an installation to create locally. |

Three properties are deliberate:

- **Fail the save.** `probeWriteAccess` runs *before* anything is persisted. A
  setting that saved but cannot be written to is worse than a rejected save —
  the admin would believe the fleet points at a private repo that serves
  nothing.
- **The token lives on the hub.** Stored `encryptSecret`-encrypted in
  `org_settings.registry_token_enc`, the same pattern as `auth_config`'s OAuth
  secrets. It is never returned by any endpoint and never copied to a laptop.
  Reads are authenticated with it because GitHub answers an anonymous fetch of
  a private repo with `404` — without a hub-held token a private registry
  simply cannot be served to a fleet.
- **No silent public fall-back.** When the hub is unreachable, the local
  server's `/registry/flows` returns `502` rather than falling back to the
  public registry. An org that sealed itself away must never be shown the
  community catalogue because the hub had a bad minute.

The copy is **one-time**, not a mirror: it imports the community flows present
at switch time. Moving back to the public repo needs **no reverse copy** — the
community flows are already public, and writing them into a repo the org has no
relationship with would leak the org's credential into the commit author.

#### 6.1.2 Browsing both registries

`resolveRegistryRead` answers **one repo per org**, so after a switch to a
private repo the real community catalogue becomes invisible and uninstallable
from the hub UI. The one-time copy masks this at switch time (the org repo
starts as a superset), but any flow published to community afterwards is
unreachable.

`resolveRegistrySource(db, orgId, secretKey, source)` adds a second axis:
`source` is `'org' | 'community'`, absent meaning `'org'` for back-compat.

Two rules, both load-bearing:

- **The caller picks a SOURCE, never a repo.** This route holds the org's
  `contents:write` PAT. Accepting `?repo=owner/name` would make it a proxy that
  spends that credential against any repo the token can reach — a cross-tenant
  read driven by a server-side secret. Only two names are reachable and both are
  ones the server already knows; a `repo` in the query is ignored, and a
  `source` that is not exactly `org` or `community` is a **400**, not a silent
  fallback to the org repo (a stale client would otherwise show private flows
  under a "Community" heading — the exact confusion the feature exists to
  remove).
- **`source=community` never sends the org token.** The PAT is scoped to the
  org's repo; attaching it to a public cglab-owned repo leaks the credential to
  a repo the org has no relationship with and into GitHub's access logs.
  Anonymous is also simply what a public repo needs. Pinned by tests on both
  browse and install.

`source=community` keeps the org's configured **branch** — a second branch
setting for the community repo would be left at `main` by everyone.

The UI shows the switcher only when the org actually has a private registry
(`showRegistrySourcePicker`); with one registry, two options that do the same
thing read as a broken control. The shared `FlowEditorModal` gained two
host-supplied, optional props — `tabLabels` and `registryToolbar` — so the
standalone client is untouched and keeps its "My Flows" / "Community" wording.

#### 6.1.1 Mutation testing: what the score does not say

`flowRegistry.ts` finishes at **92.2%** mutation score (306/332 killed, 0
uncovered); `adminFlowRegistry.ts` at **100%**. The 26 survivors are not 26
holes, and the split matters more than the percentage.

**Genuinely equivalent — unkillable by any test.** A guard whose removal
changes nothing observable, because a check further down rejects the same bad
input and produces the identical result:

- `if (!resp.ok)` in the copy loop — GitHub error bodies are never valid flow
  documents, so the `!flow?.name || !Array.isArray(flow.steps)` validation two
  lines below fails the same file into the same `failed` entry. Deleting the
  guard entirely still yields `{ copied: 0, failed: ['gone.json'] }`.
- `typeof meta !== 'object'` in `probeWriteAccess` — an array or string body has
  no string `full_name`, so the next clause rejects it with the same message.
- `.catch(() => null)` → `undefined`, and the `?.` in `meta?.permissions?.push`
  and `serializeRegistryFlow`'s `flow?.name` — callers validate before reaching
  them, so `null` vs `undefined` never surfaces.

These are defence in depth: they keep the *reason* for a failure legible and
survive future edits to the checks below them, but no test can distinguish
them. Killing them would mean asserting on internals that carry no behaviour.

**Real gaps, found and fixed.** The first pass showed 38 survivors; ~20 tests
were written against them and the score did not move. The tests were wrong:

- Several let the fake `throw` on `PUT`, then asserted `failed: ['x.json']`. The
  loop's `catch` records a thrown write under that same filename, so the test
  passed against correct code **and** against the mutant — it could not fail.
  Fixed by having the fake *record* writes and asserting `writeAttempts === []`:
  the mechanism, not just the outcome.
- A comment claimed a test killed `!flow?.name || ...` → `&&` while it killed
  nothing. The comment was written from intent, not from a run.
- `toMatchObject` hid extra fields; copy-result assertions now use `toEqual`.
- A verification script checked the pre-mutation backup rather than the live
  file, reporting "SURVIVED" for mutants it had never applied.

`scripts/killcheck-cglab138.sh` is the fix for the last two: it applies one
mutant, greps the **live** file to confirm the replacement landed, runs the
tests, and prints KILLED / SURVIVED / NO-OP. Every claim above was made against
that output rather than against a plausible reading of the code.

A mutation score is only as honest as the tests behind it, and a test that
reports the same result for correct and broken code is worse than no test — it
looks like coverage.

---

## 7. Fleet upgrade flow (end to end)

The hub can tell the fleet "upgrade to 0.3.0-beta.32". The client decides
whether to comply, runs `agenfk upgrade --version <x>`, and reports back
via ordinary events.

### 7.1 Admin issues the directive

`POST /v1/admin/upgrade` (admin session). Body:

```json
{ "targetVersion": "0.3.0-beta.32",
  "scope": { "type": "all" }                            // or "installation" + installationId
  /* "confirmDowngrade": true if applicable */ }
```

The handler:

1. Validates `targetVersion` against the strict semver allowlist.
2. Resolves the in-scope installations.
3. **Single-pending guard** — refuses (`409`) if any in-scope installation
   already has a `pending` or `in_progress` target on a prior directive.
4. **Downgrade guard** — refuses (`409 + downgrades[]`) when the target
   moves any installation's last-known running version backwards (per
   `compareSemver`), unless `confirmDowngrade=true`.
5. Verifies the version actually exists as a public release (`releaseExists`
   callback hits GitHub by default; tests inject a stub).
6. Inserts one `upgrade_directives` row plus one `upgrade_directive_targets`
   row per in-scope installation, all in state `pending`. Audit fields
   (`created_by_email`, `request_ip`) are denormalised onto the directive.

### 7.2 Fleet polls

`upgradeSync.reconcileUpgradeDirective()` runs on a timer in every fleet
installation. One tick:

1. `GET /v1/upgrade-directive` → `{ directiveId, targetVersion, issuedAt }`
   or `204`. The hub returns the **oldest pending** directive whose
   `installation_id` matches this caller; it does **not** transition state
   on read — that's reserved for the corresponding ingest event.
2. If the local `upgrade_state` already records
   `lastDirectiveId === directiveId`, skip (re-entry safety).
3. Reject malformed `targetVersion` defensively.
4. Append `fleet:upgrade:started` to the outbox.
5. Persist intent to `upgrade_state` *before* spawning the CLI, so a crash
   mid-upgrade can be reconciled on next boot.
6. Call `flushNow(5_000)` so the `started` event lands on the hub *before*
   the upgrade can kill us.
7. Spawn `agenfk upgrade --version <target> --json` **asynchronously**.
   The CLI's last stdout line is JSON: `{ status: "upgraded" | "noop" |
   "failed", fromVersion, toVersion, error? }`.
8. On success, append `fleet:upgrade:succeeded` (with `resultVersion` =
   on-disk after the upgrade) and clear the persisted state — the hub
   becomes the single source of truth.
9. On failure, append `fleet:upgrade:failed` and persist `outcome="failed"`
   so we don't re-spawn on every poll.

#### Why the spawn is async

The CLI invocation is wired through `spawnImpl`, which returns a Promise.
A synchronous `spawnSync` would block the API server's event loop while
`agenfk upgrade` ran, which would in turn make every probe inside the
upgrade flow ("is the local API running?" curl in the CLI, the same check
in `install.mjs`) time out and report `not running`. Those probes drive
the down-then-up restart. With them broken, files would land on disk while
the in-memory process kept executing the old code — visible to admins as
"installation stuck on the old version after the upgrade succeeded". The
async spawn keeps the event loop responsive so the probes resolve
correctly and the auto-restart actually fires.

### 7.3 Boot-time replay

If `agenfk upgrade` killed the running server before it could emit
`succeeded`/`failed`, the new server boots, finds `outcome="started"` in
`upgrade_state`, and `replayPendingUpgradeOutcome()` decides:

- If `running version == intended version` → emit `fleet:upgrade:succeeded`.
- Else → emit `fleet:upgrade:failed`.

Either event is appended to the outbox like any other.

### 7.4 Hub records the outcome

The ingest path in `/v1/events` recognises any of `fleet:upgrade:{started,
succeeded,failed}` and updates the matching `upgrade_directive_targets`
row:

```
state         ← in_progress / succeeded / failed
attempted_at  ← coalesce(now)
finished_at   ← now (on succeeded/failed)
result_version, error_message ← from payload
```

Note: the `result_version` lives on the directive_target row, not on
`installations.agenfk_version`. The latter only updates from the
`X-Agenfk-Version` header (i.e. the running module). If those two diverge
after an upgrade succeeds, the running process did not actually restart —
see §5.4.

The Admin → Upgrades dashboard auto-refreshes (`refetchInterval` while any
directive has `pending > 0` or `in_progress > 0`) so the rollout is
visible live.

### 7.5 `/v1/admin/upgrade/available-versions`

Backs the "Target version" select in Admin → Upgrades.

1. `getAgenfkReleases()` hits
   `https://api.github.com/repos/cglab-public/agenfk/releases?per_page=100`,
   strips drafts and missing tags, caches the result with a 10-minute TTL.
   On a transient GitHub outage the last-good cache is served instead.
2. The route computes the org's **fleet floor** — the oldest non-null
   `installations.agenfk_version` for the session orgId, by `compareSemver`.
3. Filters releases to versions `>= floor` (when present) and sorts
   newest → oldest using `compareSemver` (semver §11-correct, including
   numeric prerelease segments — `beta.24 > beta.9`).
4. Returns `{ versions: string[], fleetFloor: string | null }`.
5. Returns `503` if the cache is empty *and* the GitHub fetch fails.

---

## 8. HTTP surface

All routes mount on one Express app (`packages/hub/src/server.ts`). "Auth"
is the guard.

### 8.1 Health & meta

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/healthz` | none | Liveness — returns `{ ok: true, version }`. |
| GET | `/auth/me` | session | Current user (org id, email, role). |
| GET | `/auth/providers` | none | Which login methods are enabled for this hub. |

### 8.2 Setup & onboarding

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/setup/initial-admin` | none, single-shot | First admin if `users` is empty. |
| POST | `/auth/login` / `/auth/logout` | none / session | Email+password sign-in. |
| GET | `/auth/google/start` & `/callback` | none | OIDC. |
| GET | `/auth/entra/start` & `/callback` | none | OIDC. |
| POST | `/auth/device/start` / `poll` / `approve` | none / none / session | CLI device-code login. |
| POST | `/hub/invite/create` | admin session | Mint a magic-link invitation. Response: `{ inviteToken, hubUrl, joinCommand: "agenfk hub join <hubUrl> <inviteToken>", expiresAt }`. |
| POST | `/hub/invite/redeem` | none | Bind installation to api_key. |

### 8.3 Ingest (client → hub)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/v1/ping` | api_key | Cheap "creds good?" check: `{ ok, orgId, installationId }`, where `installationId` is the installation a bound key belongs to (`null` for an org-wide key). |
| POST | `/v1/events` | api_key | `{ events: HubEvent[] }`. Returns `{ ingested, skipped, rejected, installationId }`. Stamps the batch's `X-Agenfk-Version` onto each new event row's `reporting_version` and onto the installation row. |
| GET | `/v1/upgrade-directive` | api_key | Oldest *pending* directive for this installation, or `204`. |
| POST | `/v1/repo-settings/init` | installation key | Claim a repository's verify command; first writer wins (§13.2). 403 `admin_required` for a key a non-admin member owns. |
| POST | `/v1/receipts` | installation key | Publish a verification or review receipt, write-once (§13.4). |

### 8.4 Distribute (client → hub, read-mostly)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/v1/flows/active` | api_key | `{ flow, hubVersion }` for the org/project, or `{ flow: null }`. Honours `If-None-Match` → `304`. |
| GET | `/v1/repo-settings?repo` | api_key | The repository's command, revision, receipts mode and producers, or `{ settings: null }`. ETag-cached. |
| GET | `/v1/ci/receipts*` | `ci_` token | Read-only receipt lookup for CI (§13.5). |

### 8.5 Query (admin dashboard)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/v1/timeline` | session | Recent events (paginated, filterable by `users`, `types`, `projects`, `itemTypes`, `from`, `to`). Each row includes `reporting_version`. |
| GET | `/v1/histogram` | session | Daily/hourly buckets honouring the same filter set + `tzOffsetMin`. Backs both the org-wide and per-user activity timelines, including the **Today** (intra-day, hour-bucketed) range. |
| GET | `/v1/projects` | session | Distinct `remote_url` chips for the project filter. |
| GET | `/v1/event-types` | session | Distinct event-type strings. |
| GET | `/v1/item-types` | session | Distinct item types + counts honouring current filters. |
| GET | `/v1/users` | session | Active users + last-seen + counts. |
| GET | `/v1/metrics` | session | Aggregate counters. |
| GET | `/v1/usage/cards` | session | Closed cards with their token usage (latest `item.closed` `payload.usage` per card). |
| GET | `/v1/usage/overview` | session | Usage over the board filters, by installation, user, harness/model and day (`byDay`, the viewer's days via `tz`/`tzOffsetMin`). Every `step.transitioned` and `item.closed` carries the card's own usage to date (`usage.own`, descendants excluded); the hub keeps a ledger per card over its whole history, ordered by when each snapshot was read (`own.asOf`), and credits each in-window event with what its snapshot adds (late turns land once, in any event order, across reopens; after a snapshot drops - a restored backup - spend is credited again from the next snapshot). Steps from older versions count as deltas; their closes (subtree totals) are never summed. A card's current step is not on the hub until it moves. Reports `unmeasuredSteps`, `incompleteSteps`, `recoveredAtClose`, `malformedEvents`, `truncated`. Usage by PR is `/v1/usage/prs`. |
| GET | `/v1/usage/prs` | session | Usage by PR, one page at a time (GH-396). The board filters pick the PRs (registered or updated in the window, by the people chosen); `repos` (owner/repo list, any case), `q` (a PR number, with or without `#`, or part of the card title, matched literally), `status` (`closed` / `open`), `sort` (`opened` default, `pr`, `card`, `createdBy` by known name, `tokens`, `input`, `cacheRead`, `cacheWrite`, `output`, `cost` = `costUsd` + stored `estimatedCostUsd`), `dir`, `page` (past the end: the last page), `pageSize` (25, at most 100). A PR not closed yet sorts last on a usage column. Ties: newest opened, then repo, then number. Returns `rows` (repo, pr_number, item, opened_at, closed_at, `created_by` = the first `pr.opened`'s user, `url` = the PR on github.com from the payload slug, null on any other host, usage), `total`, `page`, `pageSize`, `sort`, `dir`, `repos` (before the table's own filters), `costWithoutEstimate` (under a cost sort: PRs with turns no price was stored for, `unpricedTurns` > 0; they sort at the cost stored, and the page adds those turns at today's prices), `malformedEvents`. PR usage = anchor card's latest close (card + subtree), `null` while open or after a step left the closed status; a PR is its repo + number, its anchor the latest registration across the org. |

### 8.6 Admin (`/v1/admin/*`, all session+admin)

| Method | Path | Notes |
|---|---|---|
| GET / PUT | `/auth-config` | Read or update per-org auth providers + email allowlist. |
| GET / POST / DELETE | `/api-keys` | Manage installation tokens. |
| GET / POST / DELETE | `/ci-tokens` | Mint (shown once), list and revoke read-only `ci_` tokens (§13.5). |
| GET, PUT | `/repos`, `/repos/revisions`, `/repos/command`, `/repos/mode`, `/repos/producers` | Repository settings: command revisions, receipts mode + Shadow threshold, producer allowlist (§13.2). |
| GET / POST / PUT / DELETE | `/users` (and `/users/invite`, `/users/:id`) | Admin user management. `POST /users/invite` body: `{ email, role, password? }` — password optional (omit for an SSO-only invite, in which case the row is created with `password_hash=NULL` and the user must sign in via Google/Entra). |
| GET / POST / PUT / DELETE | `/flows`, `/flows/:id`, `/flows/default`, `/registry/flows`, `/flows/install` | Flow CRUD plus a community registry installer. |
| GET / PUT | `/flow-assignments` | Bind a flow to an org or project scope. |
| GET | `/projects` | Discovery list of `(project_id, remote_url, last_seen)` derived from `events`. |
| GET | `/installations` | Per-installation rollup (`agenfk_version`, `agenfk_version_updated_at`, last_seen, identity). |
| GET / POST | `/upgrade` | List directives (with rolled-up progress) / issue a new directive. |
| GET | `/upgrade/available-versions` | Versions an admin can target — public GitHub releases filtered to `>= fleet_floor`, newest → oldest. |

---

## 9. Dashboard

The hub UI is a React/Vite SPA served by the hub itself. Its main views:

- **Org dashboard** — fleet-wide rollups, the activity timeline (with
  `7d / 30d / 90d / Today` ranges; Today is hour-bucketed and shows events
  emitted within the current local day), top users/projects/types.
- **User detail** — same timeline scoped to a single user, plus a
  Recent Events list. Each event row shows its emitting type, item type,
  external tracker id, project, item title, occurred-at, and a green
  `v<version>` badge sourced from `events.reporting_version`.
- **Admin → API keys** — issue and revoke installation tokens.
- **Admin → Users** — invite admins/viewers, manage roles.
- **Admin → Flows** — author/edit flow definitions (via
  `@agenfk/flow-editor`), assign them to org/project scope, install from
  the community registry. **Saving a flow here is the publish**: the write
  bumps `flows.version`, which is the ETag of `GET /v1/flows/active`, so every
  installation picks it up on its next poll (§6). There is no separate publish
  step and no Publish button — the hub holds the org's registry `contents:write`
  PAT and exposes no route that spends it, so the hub's `RegistryClient`
  simply omits `publishToRegistry` (optional on the interface) and the editor
  hides the button. Authors who need to push a flow to a registry repo do it
  from their own machine, where `gh` holds their credentials:
  `agenfk flow publish <id> [--registry owner/repo]`.
- **Admin → Installations** — list of every installation that has spoken
  to the hub, with their last-known running version and last-seen
  timestamp. Divergence between `agenfk_version` here and the
  `result_version` of a recent succeeded directive is the signature of
  a stuck process (§5.4–5.5).
- **Admin → Upgrades** — issue directives, watch rollout progress live.
- **Admin → Auth** — configure password / Google / Entra and the email
  allowlist.

All event timestamps are stored as ISO-UTC and rendered in the viewer's
timezone (the UI passes `tzOffsetMin` so server-side date-bucketing aligns
with the wall clock the admin sees).

---

## 10. Observability & operability

- **`/healthz`** — liveness probe; returns the running hub version too,
  surfaced in the hub UI sidebar.
- **Halted-flusher banner** — surfaces the per-installation "I gave up
  after 5 consecutive 4xx" state so admins notice token rotations.
- **Auto-refresh on Upgrades page** — polls `/v1/admin/upgrade` every 5 s
  while any directive is live, then stops, so an admin watching a rollout
  sees rows transition without page reloads.
- **Per-event reporting version** — the green `v<version>` badge on each
  Recent Events row makes "the upgrade said success but this process is
  still stuck" visible in real time.
- **Auto-refresh on directives** — same five-second refetch logic for the
  Installations view so version drift propagates as soon as the next
  fleet flush completes.

---

## 11. Identity-provider setup

Operator-side configuration for Google and Microsoft Entra OIDC. Both
providers redirect the user back to a hub callback URL — that URL **must
be registered with the IdP exactly as it will appear in production**, so
work out your hub's public origin first (`AGENFK_HUB_PUBLIC_URL`, e.g.
`https://hub.acme.com`).

### 11.1 Google Workspace / Google OAuth

1. **Pick a project** in [Google Cloud Console](https://console.cloud.google.com).
2. **OAuth consent screen** (APIs & Services → OAuth consent screen):
   - User type: *Internal* if every signed-in user belongs to your
     Workspace; *External* otherwise.
   - App name, support email, developer contact: required.
   - Scopes: add `openid`, `email`, `profile`. The hub does not need any
     Google API beyond OIDC userinfo.
3. **Create the OAuth client** (APIs & Services → Credentials → *Create
   credentials* → *OAuth client ID*):
   - Application type: **Web application**.
   - Authorised redirect URI: `<AGENFK_HUB_PUBLIC_URL>/auth/google/callback`
     (e.g. `https://hub.acme.com/auth/google/callback`).
   - Save. Google shows the **client ID** and **client secret** once.
4. **In the hub** (signed in as admin → **Admin → Auth**):
   - Toggle **Google** on.
   - Paste the client ID and client secret. The secret is encrypted with
     `AGENFK_HUB_SECRET_KEY` (AES-256-GCM) before persisting; only the
     decrypted form ever leaves memory during the OIDC exchange.
   - Set **Workspace domains** (`acme.com`, `eu.acme.com`) to accept only
     accounts of those Google Workspace domains. The hub checks Google's
     `hd` claim, which a consumer account does not carry; the domain of the
     email address does not prove Workspace membership. Leave it empty to
     accept any Google account.
   - Optionally tighten the **email allowlist** (`acme.com`,
     `*.subsidiary.com`, or specific addresses).
   - Save.
5. **Invite users** (**Admin → Users → Invite user → Auth method: SSO
   only**) so they're allowed to complete the SSO sign-in. Without an
   invite they'll get a 403 "Account not invited" even with a valid
   Google login. The first sign-in upgrades their row in place.

Things that commonly go wrong: redirect URI mismatch (must match the
public origin the hub sees, not `localhost` if you're running behind a
reverse proxy — set `AGENFK_HUB_PUBLIC_URL` and the `X-Forwarded-Proto`/
`X-Forwarded-Host` headers); consent screen still in test mode (External
users will be blocked until it's published or they're added as test
users); `email_verified=false` from Google (the hub rejects with 403, by
design).

### 11.2 Microsoft Entra (Azure AD)

1. **Register the application** in the [Microsoft Entra admin
   center](https://entra.microsoft.com) → *Identity → Applications → App
   registrations → New registration*:
   - Name (anything you like — appears on the consent prompt).
   - Supported account types: pick the narrowest one that fits.
     *Single tenant* is correct when only your own tenant should sign in.
     *Multitenant* if you want users from any Entra tenant. Personal
     Microsoft accounts are off by default; enable only if you really
     need them.
   - Redirect URI: platform **Web**, value
     `<AGENFK_HUB_PUBLIC_URL>/auth/entra/callback`.
   - Register. Note the **Application (client) ID** and the **Directory
     (tenant) ID** from the Overview page.
2. **API permissions** (the same blade): the default Microsoft Graph
   `User.Read` is enough — the hub only needs the OIDC scopes
   `openid email profile` and reads the resulting id-token claims.
   *No admin consent is required for these scopes.*
3. **Client secret** (*Certificates & secrets → New client secret*):
   - Description + expiry. Pick the shortest expiry your operations can
     handle and put a rotation reminder somewhere.
   - Copy the **Value** field (not the Secret ID) — Entra shows it once.
4. **Token configuration** (recommended): under *Token configuration →
   Add optional claim*, add `email` to the **ID token**. Some tenants
   don't emit `email` by default; without it the hub falls back to
   `preferred_username`, which on consumer/MSA accounts is not always an
   email. Adding the optional claim avoids surprises.
5. **In the hub** (**Admin → Auth**):
   - Toggle **Microsoft Entra** on.
   - **Tenant ID**: paste the Directory (tenant) ID from step 1, a GUID,
     or one of the tenant's verified domains (`contoso.onmicrosoft.com`).
     The hub refuses `organizations`, `common` and `consumers`: their
     discovery document names the issuer as a `{tenantid}` template, so no
     token verifies against it, and nothing would say which tenant a
     sign-in belongs to. Every sign-in's `tid` claim is checked against
     the tenant the discovery document's issuer names.
   - **Client ID**: the Application (client) ID.
   - **Client secret**: the *Value* you copied from step 3.
   - Optionally restrict the email allowlist.
   - Save.
6. **Invite users** the same way as for Google. The user-lookup gate is
   provider-agnostic. Or let them join on their own (section 11.4).

Things that commonly go wrong: registering the wrong tenant id (Directory
ID vs Application ID — these are easy to swap); using *Secret ID* instead
of *Value*; pasting an expired secret (rotate before the visible expiry,
not after); `id_token` missing `email` (add the optional claim above);
proxy stripping `X-Forwarded-Proto` so the hub computes an `http://…`
redirect URI that doesn't match the registered `https://…` value.

### 11.3 What the user sees

After provider config + invite:

1. User opens the hub URL → Login page shows **Sign in with Google** /
   **Sign in with Microsoft** buttons (only the providers you enabled).
2. Click → IdP consent → redirected back to
   `/auth/{google,entra}/callback?code=…&state=…`.
3. Hub validates state cookie + exchanges the code, checks the tenant
   (Entra `tid`) or the Workspace domain (Google `hd`), runs the
   allowlist, then `findInvitedSsoUser`. If they're invited, a session
   cookie is set and they land on `/`. If not, **403 "Account not invited —
   ask your admin to invite you first"** — no session cookie, no row
   created.
4. The first sign-in binds the invited row to the provider's immutable
   subject (Entra `oid`, Google `sub`) and writes a `user.sso_bind` entry to
   the audit log. A row already bound is matched by that subject only,
   never by email: an address reused after its owner left gets **403 "This
   email belongs to an account linked to another sign-in identity"**. If
   the binding should move, an admin uses **Reset** next to the provider in
   **Admin → Users**; the person's next sign-in links the account again,
   keeping its id, role and history. The reset also removes any password
   stored on the account, so an old one cannot come back with it, and
   revokes the API keys bound to the account in the same transaction: the
   person's enrolled machines stop reporting until each one runs `agenfk hub
   login` again. It does not end existing sessions: deactivate a user who has
   left first. The hub refuses (409) a reset of an account on email and
   password, which has nothing to unlink. Admin recovery
   (`AGENFK_HUB_RESET_ADMIN_EMAIL`) unlinks the recovered admin the same way.

### 11.4 Automatic join

With **Admin → Sign-in → Joining** set to *Automatic*, a first sign-in that
finds no row creates the member instead of answering "Account not invited".
The member gets the `viewer` role, is bound to the provider's subject from
the start, and the audit log records `user.jit_create`. Invited rows, rows
bound to another identity and deactivated rows behave as in 11.3; join mode
never recreates a deactivated member.

For Entra the gate is a group, set up once in the Entra admin center:

1. In the app registration, **App roles → Create app role**: allowed member
   types *Users/Groups*, value `AgEnFK.Member` (any value without spaces).
2. In **Enterprise applications** → the app → **Properties**, set
   *Assignment required* to *Yes*. Under **Users and groups**, assign the
   group that may join (CG/lab: `agenfk`, filled at onboarding) to that role.
3. In the hub, put the role value in **Microsoft Entra → Required app role**
   and set **Join mode** to *Automatic*. The hub refuses to save automatic
   join with Entra on and no required role.

Entra itself refuses a person outside the group (`AADSTS50105`). The hub
also checks the token's `roles` claim for the required role, so an app whose
assignment requirement was switched off still creates nobody. Removing a
person from the group blocks their next sign-in; it does not end a session
they already hold. Deleting the member in **Admin → Users** is not enough on
its own: while they are still in the group, their next sign-in creates them
again as a viewer. To take someone out, remove them from the group or
deactivate their row; a deactivated row is never recreated.

For Google, automatic join needs at least one Workspace domain under
**Google → Workspace domains**: without one every Google account passes the
`hd` check, so the hub creates nobody.

---

## 12. Quick reference: who owns what

| Concern | Owner | Notes |
|---|---|---|
| Activity events | Client *writes*, hub *stores* | Idempotent on `event_id`. |
| Workflow definitions (hub-bound) | Hub | Local writes refused for `source='hub'`. |
| Workflow definitions (local) | Client | Hub never sees them. |
| Fleet target version | Admin issues, fleet polls | Single-pending + downgrade guards. |
| Spawning `agenfk upgrade` | Client only | Hub never reaches the fleet. |
| Installation identity | Hub assigns at first call; client persists in api_key + outbox events. |
| Available release list | Hub (cached from public GitHub) | Fleet-floor filter is per-org. |
| `installations.agenfk_version` | Header from the running module — i.e. the version actually executing in memory. | Updates once per batch. |
| `upgrade_directive_targets.result_version` | Payload of `fleet:upgrade:succeeded` — i.e. on-disk after the upgrade. | Per-directive, not the global "running" view. |
| `events.reporting_version` | Header that delivered each individual event. | Per-event observability for stuck processes. |
| Repository verify command | Hub, once claimed | First authorized client initializes it; admins revise it (§13.2). |
| Receipts | Producer installation writes once, hub stores and decides reusability, CI reads | §13.4–13.6. |

---

## 13. CI receipts (RFC-002)

A root card's final verify and its recorded independent review already happen on
an engineer's machine. Receipts let CI reuse them instead of running the same
test command and the same review agent again. The decision record is RFC-002
("Verify Once, Reuse in CI"); this section is how the hub implements it.

### 13.1 Trust model

- **A receipt is a claim, not an attestation.** The hub knows *which installation*
  published it (the installation-bound api key on the request; the body's own
  claim is never read). It cannot prove what ran on that workstation. An org
  that turns receipts on trusts its enrolled machines the way it trusts their
  commits.
- **Only allowed producers count.** Each repository has a producer mode
  (RFC-002 Amendment 1). Under **Only these installations** (`listed`, the
  default) its producer allowlist of installation ids decides. Under **All
  installations in the organization** (`all`) any installation of the org
  whose `retired_at` is null counts, decided live: an installation that joins
  later counts with no admin action, and retiring one stops its receipts
  counting. A receipt from an installation that is not an allowed producer is
  stored but marked not reusable (`producer_not_allowed`). Org-wide api keys
  bound to no installation can never publish (`installation_key_required`).
  CI also re-checks the rule at read time (`producerAllowed`), so removing a
  producer from the list, or retiring an installation under `all`, stops its
  earlier receipts from qualifying.
- **`all` trades the allowlist for the org's enrolment.** Under `all`, any
  machine that joins the org can produce a receipt that lets CI skip a job in
  Enforce. The hub still records which installation published each receipt,
  and the pinned command and exact-tree match still hold. It fits an org where
  joining the hub already requires a managed machine.
- **Content is compared byte for byte.** CI computes the tree of its own
  checkout (`HEAD^{tree}`, which on a `pull_request` run is the PR's merge
  result) and only a receipt taken on that exact tree qualifies. Any change,
  including to CI workflows, lockfiles and test configuration, or a base branch
  that moved under the merge, rules the receipt out.
- **Human gates are not receipts.** A review receipt reports the approvals and
  overrides on the card (`humanGates`); neither a receipt nor a green CI job
  creates an approval.

### 13.2 Repository settings

`repo_settings` holds one row per org and canonical repository (the same
canonical remote URL as `events.remote_url`, so ssh and https spellings are one
repository):

| Setting | Meaning |
|---|---|
| `verify_command` + `revision` | The authoritative verify command. The first authorized installation that syncs the repository claims it from its declared command (`POST /v1/repo-settings/init`, first writer wins atomically). After that the hub is authoritative: clients adopt it on sync and a local setting cannot replace it. An admin revision (`PUT /v1/admin/repos/command`) bumps `revision`; every revision is kept in `repo_command_revisions` with who made it. |
| `receipts_mode` | `off` (default), `shadow` or `enforce`. |
| `shadow_threshold` | Admin-set, no default. `enforce` is refused while it is unset. |
| `producer_mode` | `listed` (default: the `repo_producers` allowlist decides) or `all` (every live installation of the org). Switched by an admin with `PUT /v1/admin/repos/producer-mode` (`{ repo, producerMode }`), audited as `repo.producer-mode`. Hubs created before the column gain it at boot, with every existing repository on `listed`. |
| producers | `repo_producers`: the installations whose receipts may be reused under `listed`. The list is kept untouched while `all` is on, stays editable, and applies again when the repository is switched back. |

`GET /v1/repo-settings` (what installations sync and store as
`hubRepoSettings`) carries `producerMode` beside `producers`; a client reading
an older hub that sends no mode treats it as `listed`. The ETag covers the mode.

Commands run from the repository root on every machine, so they must be
portable. The client rewrites an absolute path inside the checkout to a
repo-relative one and refuses the command whole if any path points outside the
checkout or into a home directory. The hub refuses machine-specific paths too.
A repo-relative script (`./scripts/verify.sh`) is the way to express a complex
command.
This is a portability check, not a sandbox: it reads the command as written, so a
command can still reach outside the checkout through what the shell expands
(`$HOME`, `eval`, a symlinked directory). Reuse rests on CI requiring the exact
tree and the current command revision AND on trusting the allowlisted producers:
those two checks do not pin scripts outside the repository, and neither does this one.

### 13.3 Modes

| Mode | Root card's final gate | CI |
|---|---|---|
| `off` | Today's behaviour, including closing on a green already on record. | `agenfk ci check` answers "run" (`receipts_off`). |
| `shadow` | Runs the authoritative command fresh, even when a green is on record or a sibling root card verified the same tree, and publishes receipts. | Evaluates receipts and reports whether it *would* reuse (`would-reuse`), but always runs the step. |
| `enforce` | As shadow. | Skips the gated steps when a receipt qualifies. |

Child cards keep deferring to their parent; only the root card (the one the PR
is opened for) runs fresh and produces receipts.

### 13.4 Receipts

Installations publish with `POST /v1/receipts` (installation key). Two kinds:

- **verification** — the root card's fresh, successful run: card snapshot (id,
  title, close time, owner, who closed it, issue/PR link), execution id,
  command and revision, start/finish, exit code, content (commit, git tree,
  tree-state hash and its version), and the run's log.
- **review** — a recorded independent review (`agenfk review record`, with
  `--lens` per lens covered, default `general`): reviewer and authors with the
  server's independence verdict, the reviewed range, lenses, findings with their
  dispositions, unreviewed fixes after the review, the transcript's sha256
  (never the transcript or its path), human gates, and content.

Storage rules:

- **Write-once and idempotent.** The receipt id is the primary key. The same
  body again is a `duplicate` (200); a different body under a taken id is a
  conflict (409) and the original never moves.
- **Reusability is decided at write time** by the hub, from the allowlist, the
  report cap and the producer's own offer, and the first reason that applies is
  stored (`producer_not_allowed`, `report_over_cap`, `not_reusable_by_producer`).
  A review the server judged not independent, with too many unreviewed fixes,
  or with uncommitted changes is published with `reusable: false` so Shadow can
  count it.
- **Reports are gzipped in the hub database** (SQLite or Postgres), capped at
  32 MiB of uncompressed log (`receiptReportMaxBytes`). An over-cap receipt is
  stored without its report and is not reusable.
- **Delivery is acknowledged.** The client marks a receipt `acked` only when the
  hub answered with its id; errors leave it `pending` for the next tick, and a
  4xx refusal is `rejected` with a card comment. A delivery failure is never
  recorded as a success.
- **The log is redacted before upload** (`packages/server/src/hub/redact.ts`):
  known secret formats (agenfk keys and CI tokens, GitHub, AWS key ids, Slack,
  `sk-` API keys, JWTs, private-key blocks, `Bearer` values, URL passwords),
  values assigned to secret-named keys, every value of a secret-named
  environment variable of the machine (8+ characters), and the home directory
  (`~`, so the username does not travel). Each is a visible
  `[REDACTED:<kind>]`; the report carries the count. The local log is not
  changed, and the receipt never sends the log's local path. This is best
  effort: a secret in an unknown format that is not in the environment still
  goes up, so keep secrets out of test output.

### 13.5 CI tokens and the read API

CI reads with a `ci_` token an org admin mints (`POST /v1/admin/ci-tokens`).
It lives in its own table (`ci_tokens`, hash only), so no installation route
accepts it: it cannot write events or receipts, claim a command or read flow
selection. A token covers one repository by default (`repo`), or the whole
organisation when asked for explicitly (`scope: "org"`). Issuance and
revocation are audited (`ci-token.issue`, `ci-token.revoke`).

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/ci/receipts?repo&kind&pr&tree&lens` | Candidates, newest first. By `pr` first (the latest `pr.opened`/`pr.updated` event links the PR to its root card), falling back to `tree` when that card has no receipt of the kind, or none for the tree CI asks about (a PR of several root cards, registered on one that closed before the others). `lookup.by` then says `tree`. `lookup.by` says which answered. Each candidate carries its tree, commit, command revision, `reusable` + reason, producer and `producerAllowed`, lenses (reviews), and report availability. Also returns the repository's current command, revision and mode. |
| GET | `/v1/ci/receipts/:id` | One receipt as published, plus the summary. |
| GET | `/v1/ci/receipts/:id/report` | The run's log, inflated, as `text/plain`. |

A repository token asking about another repository gets 403
`repo_out_of_scope`. Another org's receipt answers exactly like one that does
not exist (404), so the API reveals nothing about other tenants.

### 13.6 `agenfk ci check` and the GitHub Action

```
agenfk ci check --kind verification|review [--lens <name>] [--policy run|require]
                [--max-age <days>] [--report-dir .agenfk-ci] [--hub <url>]
```

Hub URL from `--hub` or `AGENFK_HUB_URL`, token from `AGENFK_CI_TOKEN`;
repository and PR from the GitHub environment (or `--repo`/`--pr`, or the
`origin` remote elsewhere). The call is the mapping: `--kind verification`
stands for the repository's verify command, `--kind review --lens security` for
a review that performed the security lens. A review call must name its lens; a
general review never stands in for a lens it did not perform.

A candidate qualifies only if it has the checkout's tree, the current command
revision (verification) or the lens (review), is reusable, its producer is
still allowed, it is younger than `--max-age` when given, and its report (or
findings) downloads. Then:

| Exit | Meaning |
|---|---|
| `0` | Enforce and a receipt qualifies: skip the gated steps. The report or findings are in `--report-dir`. |
| `10` | Run the steps: Off, Shadow, nothing qualifies, or the hub could not answer under `--policy run`. |
| `1` | `--policy require` in Enforce (or with the hub unreachable) and nothing qualifies, or a usage error. |

A hub error or timeout is never `0`. The command writes `run`, `decision`,
`reason`, `receipt-id`, `would-reuse` and `mode` to `$GITHUB_OUTPUT`, and a
summary with a "Reused result" label and the original execution or review ids
to `$GITHUB_STEP_SUMMARY`.

The composite action `actions/ci-check` wraps it. Gate expensive **steps**,
never a whole job (GitHub counts a skipped job as a passing required check),
and test for `!= 'false'` so a check that never wrote its output runs them:

```yaml
- uses: actions/checkout@v4
- id: receipt
  uses: cglab-public/agenfk/actions/ci-check@v2.1.0
  with:
    kind: verification
    hub-url: https://hub.example.com
    token: ${{ secrets.AGENFK_CI_TOKEN }}
    agenfk-version: 2.1.0
- if: steps.receipt.outputs.run != 'false'
  run: npm test
```

Builds, deployment smoke tests, environment checks and any review lens no
receipt covers stay ordinary CI steps.

### 13.7 Rollout and fallback

1. Leave the repository on `off` while it adopts the hub's verify command.
2. Allow its producers and switch it to `shadow`. Root cards run fresh and
   publish; CI runs everything and reports whether it would have reused.
3. Set the Shadow threshold and switch to `enforce`.

Anything missing, stale, incompatible or unavailable runs the ordinary step, or
fails the job under `--policy require`; setting the mode back to `off` restores
today's behaviour everywhere.

**Not in v1** (follow-up story): recording Shadow agreement on the hub, allowing
Enforce only once the threshold is actually met with zero wrong reuses,
returning a repository to Shadow after a wrong reuse, and re-running a random
sample of reused jobs in Enforce with automatic producer revocation.
