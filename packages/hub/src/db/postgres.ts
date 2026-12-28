import { AsyncLocalStorage } from 'async_hooks';
import type { HubDb, Params, RunResult } from './types';
import { toPostgres } from './dialect';
import { sanitizeRemoteUrl, remoteUrlFromRepo } from '../util/remoteUrl.js';

// `pg` is loaded lazily so installations that only use SQLite don't pay the
// require cost. The Pool / Client types are imported from `pg` directly.
import type { Pool, PoolClient, QueryResult } from 'pg';

const SCHEMA_PG = `
  CREATE TABLE IF NOT EXISTS orgs (
    id TEXT PRIMARY KEY,
    name TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS api_keys (
    token_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    label TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    installation_id TEXT,
    os_user TEXT,
    git_name TEXT,
    git_email TEXT,
    user_id TEXT,
    expires_at TIMESTAMPTZ
  );

  -- agenfk_version + agenfk_version_updated_at added in Story 7 of EPIC 541c12b3.
  CREATE TABLE IF NOT EXISTS installations (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    first_seen TIMESTAMPTZ NOT NULL,
    last_seen TIMESTAMPTZ NOT NULL,
    os_user TEXT,
    git_name TEXT,
    git_email TEXT,
    agenfk_version TEXT,
    agenfk_version_updated_at TIMESTAMPTZ,
    retired_at TIMESTAMPTZ,
    retired_by_user_id TEXT,
    retired_by_email TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL,
    type TEXT NOT NULL,
    project_id TEXT,
    item_id TEXT,
    item_type TEXT,
    remote_url TEXT,
    item_title TEXT,
    external_id TEXT,
    reporting_version TEXT,
    payload TEXT NOT NULL,
    child_hub_id TEXT,
    actor_kind TEXT NOT NULL DEFAULT 'human'
  );
  CREATE INDEX IF NOT EXISTS idx_events_org_time ON events(org_id, occurred_at);
  CREATE INDEX IF NOT EXISTS idx_events_user_time ON events(org_id, user_key, occurred_at);
  CREATE INDEX IF NOT EXISTS idx_events_type_time ON events(org_id, type, occurred_at);

  CREATE TABLE IF NOT EXISTS rollups_daily (
    org_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    day TEXT NOT NULL,
    events_count INTEGER NOT NULL DEFAULT 0,
    items_closed INTEGER NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    validate_passes INTEGER NOT NULL DEFAULT 0,
    validate_fails INTEGER NOT NULL DEFAULT 0,
    prs_opened INTEGER NOT NULL DEFAULT 0,
    transitions_judged INTEGER NOT NULL DEFAULT 0,
    transitions_compliant INTEGER NOT NULL DEFAULT 0,
    child_hub_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (org_id, child_hub_id, user_key, day)
  );
  CREATE INDEX IF NOT EXISTS idx_rollups_org_day_user ON rollups_daily(org_id, day, user_key);

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    -- Display name as the identity provider reports it. Nullable: password
    -- invites carry no name, and an IdP may withhold the claim.
    name TEXT,
    password_hash TEXT,
    provider TEXT NOT NULL,
    provider_subject TEXT,
    role TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ,
    -- 'jit' when a first SSO sign-in created the row; NULL when an admin did.
    join_source TEXT
  );

  CREATE TABLE IF NOT EXISTS device_codes (
    device_code TEXT PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    org_id TEXT,
    token_hash TEXT,
    approved_at TIMESTAMPTZ,
    -- Identity of the machine that started this code, so the token can be
    -- BOUND when it is issued at approve time. Without it the device flow
    -- produced an unbound key, and an unbound key is never handed a fleet
    -- directive — the install went permanently invisible. (BUG 159360db.)
    -- approved_by is who approved; consumed_at is set by the one poll that
    -- collects the approval and mints the key, whichever hub process answers it.
    approved_by TEXT,
    consumed_at TIMESTAMPTZ,
    installation_id TEXT,
    os_user TEXT,
    git_name TEXT,
    git_email TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_device_codes_user_code ON device_codes(user_code);

  -- Loopback PKCE self-enrollment grants (INFRA-463, phase 2). See sqlite.ts.
  CREATE TABLE IF NOT EXISTS enroll_grants (
    code_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    os_user TEXT,
    git_name TEXT,
    git_email TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_enroll_grants_expires ON enroll_grants(expires_at);

  -- Admin CLI sign-in (CGLAB-702). A code the CLI starts and a signed-in admin
  -- approves in the browser; kept apart from device_codes so an admin code can
  -- never be redeemed as an installation key, nor the other way round.
  CREATE TABLE IF NOT EXISTS admin_device_codes (
    device_code TEXT PRIMARY KEY,
    user_code TEXT NOT NULL UNIQUE,
    org_id TEXT,
    user_id TEXT,
    approved_at TIMESTAMPTZ,
    -- Set by the one poll that collects the grant; the token is minted then,
    -- so no plaintext waits anywhere between approval and collection.
    consumed_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- The admin CLI's bearer tokens: a second carrier for a user's session, held
  -- as a hash. Whether its user may act, and as what, is read from users on
  -- every request, as for the cookie.
  CREATE TABLE IF NOT EXISTS admin_cli_tokens (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    -- The device grant that minted it. UNIQUE: one grant can never yield a
    -- second token, whatever fails part-way through issuing the first.
    grant_code TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_admin_cli_tokens_org ON admin_cli_tokens(org_id);

  CREATE TABLE IF NOT EXISTS used_invites (
    nonce TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    used_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Hub federation (CGLAB-181): child hubs enrolled with this (parent) hub,
  -- and the federation keys they authenticate with. A federation key is a
  -- principal of its own — never an api_keys row — so the two credential
  -- kinds cannot reach each other's routes. detached_at is the parent-side
  -- "leave the group" marker: every federation route refuses a detached hub
  -- even if its key row was not revoked.
  CREATE TABLE IF NOT EXISTS child_hubs (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    hub_version TEXT,
    first_seen TIMESTAMPTZ NOT NULL,
    last_seen TIMESTAMPTZ NOT NULL,
    detached_at TIMESTAMPTZ,
    detached_by_user_id TEXT,
    detached_by_email TEXT,
    release_requested_at TIMESTAMPTZ,
    release_reason TEXT,
    identity_person TEXT,
    identity_installation TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_child_hubs_org ON child_hubs(org_id);

  -- Flow dispatch (CGLAB-182): a parent hub sends one of its flows to its
  -- child hubs. The dispatch is the intent; the targets are what actually
  -- happened, one row per hub.
  --
  -- scope_type 'all' deliberately does NOT expand into target rows when the
  -- dispatch is created: 'all' means every current AND FUTURE child hub, so a
  -- hub enrolling next month has to receive it on its first poll. Targets for
  -- 'all' therefore appear lazily, the first time a hub is served.
  CREATE TABLE IF NOT EXISTS flow_dispatches (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    flow_version INTEGER NOT NULL,
    -- The definition AS DISPATCHED. A dispatch is a decision about specific
    -- content, so it carries that content rather than a pointer: reading the
    -- flow live at poll time meant an edit made after the dispatch reached
    -- whichever children had not polled yet, stored under the OLD version
    -- number — two hubs running different flows that both report the same
    -- version, and a monotonic guard that can never converge them.
    definition_json TEXT,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('all','selected')),
    created_by_user_id TEXT,
    created_by_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    cancelled_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_flow_dispatches_org_time ON flow_dispatches(org_id, created_at);

  -- state: pending | installed | failed | conflict. Only a report from the
  -- child moves it off pending — serving a directive is not the flow landing.
  CREATE TABLE IF NOT EXISTS flow_dispatch_targets (
    dispatch_id TEXT NOT NULL,
    child_hub_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    detail TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (dispatch_id, child_hub_id)
  );


  -- Group upgrades (CGLAB-183). The parent names a target version; each child
  -- fans it out over its OWN installations. Same shape as flow_dispatches, and
  -- for the same reasons: scope 'all' means every current AND FUTURE hub, so
  -- it is stored as intent and resolved per poll rather than expanded into
  -- target rows here.
  --
  -- confirm_downgrade travels with the dispatch: the parent admin confirms a
  -- backwards move once, in the blind, and the child carries the flag through
  -- its local fan-out instead of asking again.
  CREATE TABLE IF NOT EXISTS upgrade_dispatches (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    target_version TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('all','selected')),
    confirm_downgrade BOOLEAN NOT NULL DEFAULT FALSE,
    created_by_user_id TEXT,
    created_by_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    cancelled_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_upgrade_dispatches_org_time ON upgrade_dispatches(org_id, created_at);

  -- state: pending | running | cancel-pending | completed | cancelled.
  --
  -- Only a report from the child moves it off pending — serving a directive is
  -- not the upgrade landing. 'cancel-pending' means the parent has ASKED this
  -- hub to stop and has not been told it did; it is deliberately distinct from
  -- 'cancelled', which the child confirmed. detail carries the child's
  -- aggregate counts and skip reasons.
  --
  -- cancel_attempts bounds how often a cancel is re-offered, so a hub that
  -- never answers one cannot starve every other directive behind it.
  CREATE TABLE IF NOT EXISTS upgrade_dispatch_targets (
    dispatch_id TEXT NOT NULL,
    child_hub_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    detail TEXT,
    -- The sequence of the last progress report accepted for this hub. Progress
    -- reports supersede one another and can arrive out of order, so the guard
    -- is monotonic in this rather than "latest write wins".
    seq INTEGER NOT NULL DEFAULT 0,
    cancel_attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (dispatch_id, child_hub_id)
  );


  -- What a child hub's fan-out of a group upgrade actually did (CGLAB-183).
  --
  -- Recorded rather than recomputed, because the tick that REPORTS is almost
  -- never the tick that computed: the parent keeps re-serving a dispatch until
  -- the child reports, and by the next tick the machines this upgraded are in
  -- flight and would read as skipped. Re-deriving would hand the parent a
  -- fleet with no skips in it, which is the one thing the skip reasons exist
  -- to prevent.
  CREATE TABLE IF NOT EXISTS upgrade_dispatch_fanout (
    dispatch_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    upgraded INTEGER NOT NULL DEFAULT 0,
    skipped_json TEXT NOT NULL DEFAULT '[]',
    directive_id TEXT,
    -- Reporting bookkeeping (CGLAB-183 task 3). reported_seq is the sequence of
    -- the last report sent upstream and reported_json the snapshot it carried,
    -- so the next tick can tell whether anything actually MOVED — the cadence
    -- is on change plus a final completion, not one event per child per minute
    -- for the length of a rollout.
    reported_seq INTEGER NOT NULL DEFAULT 0,
    reported_json TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS federation_keys (
    token_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    child_hub_id TEXT NOT NULL,
    label TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_federation_keys_child ON federation_keys(child_hub_id);

  -- Child-side federation outbox (CGLAB-181). Rows queued for the parent hub
  -- while this hub is a child. Durable on purpose: a parent outage must cost
  -- delivery latency, never data, and the child keeps serving throughout.
  CREATE TABLE IF NOT EXISTS federation_outbox (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    rejections INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_federation_outbox_due ON federation_outbox(next_attempt_at, seq);

  CREATE TABLE IF NOT EXISTS auth_config (
    org_id TEXT PRIMARY KEY,
    password_enabled INTEGER NOT NULL DEFAULT 1,
    google_enabled INTEGER NOT NULL DEFAULT 0,
    google_client_id TEXT,
    google_client_secret_enc TEXT,
    entra_enabled INTEGER NOT NULL DEFAULT 0,
    entra_tenant_id TEXT,
    entra_client_id TEXT,
    entra_client_secret_enc TEXT,
    email_allowlist TEXT,
    google_hosted_domains TEXT,
    join_mode TEXT NOT NULL DEFAULT 'off',
    entra_required_role TEXT,
    self_enroll_ttl_days INTEGER NOT NULL DEFAULT 30
  );

  -- Per-org registry choice (CGLAB-138). Mirrors the SQLite table; see the
  -- comment there for why the token is stored encrypted and why reads are
  -- authenticated with it.
  CREATE TABLE IF NOT EXISTS org_settings (
    org_id TEXT PRIMARY KEY,
    registry_repo TEXT,
    registry_branch TEXT NOT NULL DEFAULT 'main',
    registry_token_enc TEXT,
    registry_copied_at TIMESTAMPTZ,
    identity_person TEXT,
    identity_installation TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS flows (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    definition_json TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'hub' CHECK (source IN ('hub','community','parent')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by_user_id TEXT,
    org_available INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_flows_org ON flows(org_id);

  CREATE TABLE IF NOT EXISTS flow_assignments (
    org_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'org',
    target_id TEXT NOT NULL DEFAULT '',
    flow_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by_user_id TEXT,
    PRIMARY KEY (org_id, scope, target_id)
  );

  CREATE TABLE IF NOT EXISTS upgrade_directives (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    target_version TEXT NOT NULL,
    scope_type TEXT NOT NULL,
    scope_id TEXT,
    created_by_user_id TEXT,
    created_by_email TEXT,
    request_ip TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_upgrade_directives_org_time ON upgrade_directives(org_id, created_at);

  CREATE TABLE IF NOT EXISTS upgrade_directive_targets (
    directive_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',  -- pending | in_progress | succeeded | failed | cancelled
    attempted_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    result_version TEXT,
    error_message TEXT,
    PRIMARY KEY (directive_id, installation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_udt_install_state ON upgrade_directive_targets(installation_id, state);

  CREATE TABLE IF NOT EXISTS system_state (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- First-run admin bootstrap. See packages/hub/src/auth/bootstrapToken.ts.
  CREATE TABLE IF NOT EXISTS bootstrap_tokens (
    token TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- Admin recovery (STORY a44f3697). See the SQLite schema.
  CREATE TABLE IF NOT EXISTS admin_recovery_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  -- Config audit log (STORY a89af514). See the SQLite schema.
  CREATE TABLE IF NOT EXISTS config_audit (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    at TEXT NOT NULL,
    actor_user_id TEXT,
    actor_email TEXT,
    source TEXT NOT NULL,
    ip TEXT,
    area TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    before_json TEXT,
    after_json TEXT,
    link TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_config_audit_org_at ON config_audit(org_id, at, id);

  -- People hidden by an admin (CGLAB-31). See the SQLite schema for the
  -- full rationale — selection surfaces only, historical data untouched,
  -- reversible by row delete.
  -- Audit trail for identity merges (CGLAB-65). A merge rewrites history, so
  -- who did it, when, and how much moved must be recoverable afterwards.
  -- Repoint campaigns (CGLAB-66). A hub can change DNS name without anyone
  -- rejoining, because clients hold only {url, token, orgId} and keys are
  -- org-scoped. What was missing is push-down: a campaign tells connected
  -- installations to move, and the per-target rows are what make it safe to
  -- drop the old name once every one of them has confirmed ON the new name.
  CREATE TABLE IF NOT EXISTS repoint_campaigns (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    target_url TEXT NOT NULL,
    allowed_host TEXT NOT NULL,
    created_by_user_id TEXT,
    created_by_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS idx_repoint_campaigns_org ON repoint_campaigns(org_id, created_at);

  CREATE TABLE IF NOT EXISTS repoint_campaign_targets (
    campaign_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    -- pending | succeeded | blocked_by_env | failed | cancelled
    state TEXT NOT NULL DEFAULT 'pending',
    attempted_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    reported_url TEXT,
    error_message TEXT,
    PRIMARY KEY (campaign_id, installation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_rct_install_state ON repoint_campaign_targets(installation_id, state);

  -- What each identity merge actually moved (BUG 098f8ba7). The audit row
  -- recorded only counts, so a mistaken merge — attributing one person's work to
  -- another — was permanent. A journal rather than a column on events, because a
  -- single slot is overwritten by the next merge and a chain could then never be
  -- unwound past one step.
  CREATE TABLE IF NOT EXISTS user_key_merge_events (
    merge_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    previous_user_key TEXT NOT NULL,
    PRIMARY KEY (merge_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ukme_merge ON user_key_merge_events(merge_id);

  CREATE TABLE IF NOT EXISTS user_key_merges (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    from_user_key TEXT NOT NULL,
    to_user_key TEXT NOT NULL,
    events_moved INTEGER NOT NULL DEFAULT 0,
    merged_by_user_id TEXT,
    merged_by_email TEXT,
    reverted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Where a merged-away identity went (CGLAB-72). See the SQLite schema for the
  -- reasoning: ingest resolves through this so a machine waking after the
  -- liveness window cannot resurrect a key its merge retired.
  CREATE TABLE IF NOT EXISTS user_key_aliases (
    org_id TEXT NOT NULL,
    alias_key TEXT NOT NULL,
    canonical_key TEXT NOT NULL,
    merge_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, alias_key)
  );
  CREATE INDEX IF NOT EXISTS idx_user_key_aliases_merge ON user_key_aliases(merge_id);

  -- A federation parent's record of child-hub developers' names (BUG 4159631f).
  -- They have no installation here; the name comes from the forwarded actor,
  -- recorded at /v1/federation/deliver and only for a keep-policy row.
  CREATE TABLE IF NOT EXISTS child_people (
    org_id TEXT NOT NULL,
    child_hub_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    git_name TEXT NOT NULL,
    last_seen TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (org_id, child_hub_id, user_key)
  );

  CREATE TABLE IF NOT EXISTS hidden_users (
    org_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    hidden_by_user_id TEXT,
    hidden_by_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, user_key)
  );

  -- Admin-curated model identity; see the SQLite schema for the reasoning
  -- (literal canonical name by choice, read-time only, events untouched).
  CREATE TABLE IF NOT EXISTS model_mappings (
    org_id TEXT NOT NULL,
    alias_model TEXT NOT NULL,
    canonical_model TEXT NOT NULL,
    created_by_user_id TEXT,
    created_by_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, alias_model)
  );
  CREATE INDEX IF NOT EXISTS idx_model_mappings_canonical
    ON model_mappings(org_id, canonical_model);

  -- Admin-curated provider + license class per model (CGLAB-133 follow-up).
  -- Mirrors the SQLite DDL; see the comment there for why this is keyed per
  -- artifact and matched by prefix rather than per family.
  CREATE TABLE IF NOT EXISTS model_meta (
    org_id TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    license_class TEXT NOT NULL CHECK (license_class IN ('open_weights','commercial')),
    license TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'seed' CHECK (source IN ('seed','admin')),
    updated_by_user_id TEXT,
    updated_by_email TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, model)
  );


  -- Hub-centralized JIRA (CGLAB-412). org_jira is the org's Atlassian OAuth
  -- app, registered once by an admin; the secret is an AES-GCM blob
  -- (crypto.ts). Each installation connects its OWN JIRA identity:
  -- jira_connections is keyed by the installation's hub api key (its sha256),
  -- so a relay call uses the caller's token and JIRA's own permissions apply
  -- per person. token_enc holds {access_token, refresh_token}; NULL with a
  -- last_error once the grant died. jira_oauth_pending holds a flow between
  -- start and completion: the state, then the exchanged token awaiting the
  -- starting key's redemption of a one-time completion code. Timestamps are
  -- ISO TEXT written by the app, identical in both dialects.
  CREATE TABLE IF NOT EXISTS org_jira (
    org_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_secret_enc TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jira_connections (
    key_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    token_enc TEXT,
    cloud_id TEXT,
    cloud_url TEXT,
    account_email TEXT,
    connected_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jira_connections_org ON jira_connections(org_id);

  CREATE TABLE IF NOT EXISTS jira_oauth_pending (
    state TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    return_to TEXT NOT NULL,
    completion_hash TEXT,
    token_enc TEXT,
    cloud_id TEXT,
    cloud_url TEXT,
    account_email TEXT,
    claimed_at TEXT,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_jira_oauth_pending_completion ON jira_oauth_pending(completion_hash);

  -- Repository settings (RFC-002). Mirrors the SQLite DDL above; see the
  -- comment there for what each column is for. Timestamps stay TEXT rather
  -- than TIMESTAMPTZ on purpose: the app writes the ISO string new Date()
  -- .toISOString() produces on both backends, so a row read off one replica
  -- reads identically off the other, and the revision trail compares as
  -- strings in one order.
  CREATE TABLE IF NOT EXISTS repo_settings (
    org_id TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    verify_command TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    receipts_mode TEXT NOT NULL DEFAULT 'off' CHECK (receipts_mode IN ('off','shadow','enforce')),
    shadow_threshold INTEGER,
    producer_mode TEXT NOT NULL DEFAULT 'listed' CHECK (producer_mode IN ('listed','all')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (org_id, remote_url)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_settings_org ON repo_settings(org_id);

  -- Airlock (GH-294). Mirrors the SQLite DDL; see the comment there.
  CREATE TABLE IF NOT EXISTS airlock_policies (
    org_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    policy_json TEXT NOT NULL,
    ioc_revision INTEGER NOT NULL DEFAULT 0,
    ioc_hosts_json TEXT NOT NULL DEFAULT '[]',
    ioc_updated_at TEXT,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT
  );

  CREATE TABLE IF NOT EXISTS airlock_installations (
    org_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    applied_revision INTEGER,
    applied_ioc_revision INTEGER,
    applied_at TEXT,
    reported_at TEXT,
    refused_revision INTEGER,
    refused_ioc_revision INTEGER,
    refused_error TEXT,
    refused_at TEXT,
    PRIMARY KEY (org_id, installation_id)
  );

  CREATE TABLE IF NOT EXISTS airlock_decisions (
    org_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    client TEXT,
    model TEXT,
    tool TEXT,
    capability_kind TEXT,
    target TEXT,
    decision TEXT NOT NULL,
    rule TEXT,
    mode TEXT,
    source TEXT NOT NULL,
    alert TEXT,
    item_id TEXT,
    revision INTEGER,
    policy_source TEXT,
    PRIMARY KEY (org_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_airlock_decisions_org_time ON airlock_decisions(org_id, occurred_at, event_id);

  CREATE TABLE IF NOT EXISTS airlock_learning_reports (
    org_id TEXT NOT NULL,
    host TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    hits INTEGER NOT NULL,
    proxy_hits INTEGER NOT NULL DEFAULT 0,
    upload_hits INTEGER NOT NULL DEFAULT 0,
    clients_json TEXT NOT NULL DEFAULT '[]',
    context_json TEXT,
    first_seen TEXT,
    last_seen TEXT,
    reported_at TEXT NOT NULL,
    PRIMARY KEY (org_id, host, installation_id)
  );

  -- Airlock dataset (DS-2). Mirrors the SQLite DDL; see the comment there.
  CREATE TABLE IF NOT EXISTS airlock_dataset_settings (
    org_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by_email TEXT
  );

  CREATE TABLE IF NOT EXISTS airlock_dataset (
    org_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    row_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    user_key TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    imported INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (org_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_airlock_dataset_org_time ON airlock_dataset(org_id, occurred_at, event_id);
  CREATE INDEX IF NOT EXISTS idx_airlock_dataset_org_row ON airlock_dataset(org_id, row_id);
  -- One row per row id (an import sent again, or twice at once, comes under new event ids).
  CREATE UNIQUE INDEX IF NOT EXISTS uq_airlock_dataset_row ON airlock_dataset(org_id, row_id) WHERE kind = 'row';
  -- The hosts each kept row reached (its payload's hosts, at most 50), so a learning
  -- accept labels the rows that reached a host exactly, by index, not by scanning.
  CREATE TABLE IF NOT EXISTS airlock_dataset_hosts (
    org_id TEXT NOT NULL,
    host TEXT NOT NULL,
    row_id TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    PRIMARY KEY (org_id, host, row_id)
  );
  CREATE INDEX IF NOT EXISTS idx_airlock_dataset_hosts_time ON airlock_dataset_hosts(org_id, host, occurred_at);

  CREATE TABLE IF NOT EXISTS repo_command_revisions (
    org_id TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    revision INTEGER NOT NULL,
    verify_command TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('init','admin')),
    actor_user_id TEXT,
    actor_email TEXT,
    installation_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (org_id, remote_url, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_command_revisions_repo
    ON repo_command_revisions(org_id, remote_url);

  CREATE TABLE IF NOT EXISTS repo_producers (
    org_id TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    added_at TEXT NOT NULL,
    added_by_email TEXT,
    PRIMARY KEY (org_id, remote_url, installation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_repo_producers_repo ON repo_producers(org_id, remote_url);

  -- Receipts (RFC-002). Mirrors the SQLite DDL above; see the comment there
  -- for what each column is for. reusable stays a 1/0 INTEGER rather than a
  -- BOOLEAN so both backends hand the same value back, and command_revision
  -- / report_bytes stay nullable integers - NULL means "the receipt carries
  -- no such number", which is not zero and not an empty string.
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('verification','review')),
    installation_id TEXT NOT NULL,
    card_id TEXT,
    content_tree TEXT,
    command_revision INTEGER,
    body_json TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    reusable INTEGER NOT NULL,
    not_reusable_reason TEXT,
    report_gz_b64 TEXT,
    report_bytes INTEGER,
    received_at TEXT NOT NULL,
    actor_kind TEXT NOT NULL DEFAULT 'human'
  );
  CREATE INDEX IF NOT EXISTS idx_receipts_repo
    ON receipts(org_id, remote_url, kind, content_tree);

  CREATE INDEX IF NOT EXISTS idx_receipts_card
    ON receipts(org_id, remote_url, kind, card_id, received_at);
  CREATE INDEX IF NOT EXISTS idx_receipts_recent
    ON receipts(org_id, remote_url, received_at);

  -- CI read tokens (RFC-002). Mirrors the SQLite DDL above; see the comment
  -- there. remote_url NULL is an org-wide token, never "no repository".
  CREATE TABLE IF NOT EXISTS ci_tokens (
    token_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    remote_url TEXT,
    label TEXT,
    created_at TEXT NOT NULL,
    created_by_email TEXT,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ci_tokens_org ON ci_tokens(org_id);

  -- Scoped service tokens (GH-432 / GH-433). Mirrors SQLite DDL above.
  CREATE TABLE IF NOT EXISTS service_tokens (
    token_hash TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL,
    created_by_email TEXT,
    revoked_at TEXT,
    expires_at TEXT,
    last_used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_service_tokens_org ON service_tokens(org_id);
`;

/**
 * Per-instance state held by PgAdapter. The transaction client is deliberately
 * NOT here: see txStorage.
 */
interface PgState {
  pool: Pool;
}

/**
 * The client backing the transaction the CURRENT async context is inside, if
 * any. A PG transaction is tied to a connection rather than a pool, so its
 * statements must all use one client — but scoping that client to the adapter
 * meant every concurrent request's statements joined whatever transaction
 * happened to be open, and a rollback in an admin operation silently discarded
 * unrelated event ingest that ran during it. (BUG c5e8b847.)
 *
 * AsyncLocalStorage propagates through the awaits inside the transaction
 * callback and nowhere else, which is exactly the boundary we want.
 */
const txStorage = new AsyncLocalStorage<PoolClient>();

class PgAdapter implements HubDb {
  constructor(private state: PgState) {}

  private exec_(sql: string, params: Params): Promise<QueryResult<any>> {
    const text = toPostgres(sql);
    const values = params as unknown[];
    const tx = txStorage.getStore();
    return tx
      ? tx.query(text, values)
      : this.state.pool.query(text, values);
  }

  async run(sql: string, params: Params = []): Promise<RunResult> {
    const r = await this.exec_(sql, params);
    return { changes: r.rowCount ?? 0 };
  }

  async get<T = unknown>(sql: string, params: Params = []): Promise<T | undefined> {
    const r = await this.exec_(sql, params);
    return r.rows[0] as T | undefined;
  }

  async all<T = unknown>(sql: string, params: Params = []): Promise<T[]> {
    const r = await this.exec_(sql, params);
    return r.rows as T[];
  }

  async exec(sql: string): Promise<void> {
    // Multi-statement DDL goes through pool.query directly without dialect
    // rewriting — schema bootstrap is already PG-flavoured. Raw exec callers
    // (the bootstrap and ad-hoc test helpers) own their dialect.
    const tx = txStorage.getStore();
    if (tx) await tx.query(sql);
    else await this.state.pool.query(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (txStorage.getStore()) {
      // Nested transactions aren't supported in v1 — the hub doesn't use them.
      throw new Error('PgAdapter: nested transactions are not supported');
    }
    const client = await this.state.pool.connect();
    try {
      await client.query('BEGIN');
      // Run the callback INSIDE the async-context scope, so only its own
      // statements reach this client. Concurrent work stays on the pool.
      const result = await txStorage.run(client, fn);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    } finally {
      // Nothing to unset: the client's visibility ended with the async scope.
      //
      // The one way to defeat that: async work STARTED inside the callback and
      // left unawaited — a floating promise, a setTimeout, an event handler
      // registered here — inherits this context and would route to a client
      // that has since gone back to the pool, landing a statement inside some
      // other request's transaction. AsyncLocalStorage only leaks outward like
      // this; a statement issued outside can never join us, because there is no
      // context to inherit. No call site does it today (checked across every
      // db.transaction caller), so this is a rule to keep, not a bug to fix:
      // await everything you start in here.
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.state.pool.end();
  }
}

// Backfill: PR events ingested before the repo→remote_url fallback existed have
// remote_url = NULL, stranding their repo inside the payload JSON and hiding
// them from the projects filter. Derive remote_url from payload.repo the same
// way the ingestion path now does. Parsed JS-side so this stays identical to the
// SQLite backfill and avoids jsonb casting on TEXT payloads. Idempotent (only
// touches null/empty PR rows) and exported so tests can exercise it against a
// pg-mem adapter without re-running the (non-reentrant on pg-mem) full schema.
export async function backfillPrEventRemoteUrls(adapter: HubDb): Promise<void> {
  const prRows = await adapter.all<{ event_id: string; payload: string }>(
    "SELECT event_id, payload FROM events WHERE (remote_url IS NULL OR remote_url = '') AND type IN ('pr.opened', 'pr.updated')"
  );
  for (const { event_id, payload } of prRows) {
    let repo: unknown;
    try { repo = JSON.parse(payload)?.payload?.repo; } catch { continue; }
    if (typeof repo !== 'string') continue;
    const derived = remoteUrlFromRepo(repo);
    if (derived) {
      await adapter.run("UPDATE events SET remote_url = ? WHERE event_id = ?", [sanitizeRemoteUrl(derived), event_id]);
    }
  }
}

/**
 * An index on the events ingestion table, built so it never blocks ingest
 * and never fails boot.
 *
 * - CONCURRENTLY, and NOT inside SCHEMA_PG: that batch is one multi-statement
 *   simple query, which Postgres wraps in an implicit transaction, where a
 *   plain CREATE INDEX would hold a SHARE lock on events - blocking every
 *   insert - until the batch commits. Each standalone exec() is its own
 *   implicit transaction, where CONCURRENTLY is legal.
 * - A failed concurrent build leaves an INVALID index that the planner never
 *   uses, and IF NOT EXISTS matches it by name, so it would stay forever: an
 *   invalid one is dropped (concurrently) and built again.
 * - Any failure is logged and boot goes on (the reads work, only slower).
 */
export async function ensureEventsIndexConcurrently(adapter: Pick<HubDb, 'all' | 'exec'>, name: string, spec: string): Promise<void> {
  // The index of that name ON events in the schema the unqualified DDL below
  // resolves to - not a namesake elsewhere.
  let rows: Array<{ indisvalid: boolean }> | null = null;
  try {
    rows = await adapter.all<{ indisvalid: boolean }>(
      `SELECT i.indisvalid FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = ? AND t.relname = 'events' AND n.nspname = current_schema()`, [name],
    );
  } catch (e) {
    console.warn(`[hub] ${name}: could not read the index catalog, building anyway:`, (e as Error)?.message);
  }
  if (rows && rows.length > 0 && rows[0].indisvalid) return;
  if (rows && rows.length > 0) {
    try {
      await adapter.exec(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    } catch (e) {
      console.warn(`[hub] ${name} is INVALID (a failed build) and could not be dropped; queries will not use it until it is:`, (e as Error)?.message);
      return;
    }
  }
  try {
    await adapter.exec(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${spec}`);
  } catch (e) {
    console.warn(`[hub] ${name} build skipped:`, (e as Error)?.message);
  }
}

/**
 * Per-field identity coding (GH-395) on child_hubs and org_settings. See the
 * SQLite block: deployed hubs already have both tables, so the columns only
 * ever arrive through an ALTER, and an existing binary `pseudonymize` is
 * reset to as written rather than carried over. Exported so a test can run it
 * against a pg-mem database shaped like a deployed hub; bootstrap runs it on
 * every boot, where it changes nothing after the first.
 */
export async function migrateIdentityCodingColumns(adapter: Pick<HubDb, 'all' | 'exec'>): Promise<void> {
  for (const table of ['child_hubs', 'org_settings']) {
    const cols = await adapter.all<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = '${table}'`,
    );
    const have = new Set(cols.map(c => c.column_name));
    if (have.size === 0) continue;
    for (const col of ['identity_person', 'identity_installation']) {
      if (!have.has(col)) await adapter.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} TEXT`);
    }
    if (have.has('identity_policy')) await adapter.exec(`UPDATE ${table} SET identity_policy = NULL WHERE identity_policy IS NOT NULL`);
  }
}

async function bootstrap(adapter: HubDb): Promise<void> {
  await adapter.exec(SCHEMA_PG);
  await migrate(adapter);
}

/** What a start does after the schema: the changes a database made by an older build still needs. */
async function migrate(adapter: HubDb): Promise<void> {
  await adapter.exec("DELETE FROM events WHERE type = 'tokens.logged'");
  await adapter.exec("DELETE FROM rollups_daily");
  // Backfill columns on pre-existing event tables. Use information_schema so
  // legacy DBs created before the item_type/etc columns existed migrate cleanly.
  const cols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='events'"
  );
  const have = new Set(cols.map(c => c.column_name));
  if (!have.has('item_type'))   await adapter.exec("ALTER TABLE events ADD COLUMN item_type TEXT");
  if (!have.has('remote_url'))  await adapter.exec("ALTER TABLE events ADD COLUMN remote_url TEXT");
  if (!have.has('item_title')) await adapter.exec("ALTER TABLE events ADD COLUMN item_title TEXT");
  if (!have.has('external_id')) await adapter.exec("ALTER TABLE events ADD COLUMN external_id TEXT");
  // events.reporting_version — captures the X-Agenfk-Version header that
  // delivered each event, so the admin Recent Events view can show stuck-
  // process drift (recent events still tagged with old version after upgrade).
  if (!have.has('reporting_version')) await adapter.exec("ALTER TABLE events ADD COLUMN reporting_version TEXT");
  // rollups_daily.prs_opened — added with the PR metrics initiative.
  // events.child_hub_id + rollups_daily.child_hub_id — CGLAB-184. Postgres can
  // swap the primary key in place, so no table rebuild is needed here.
  const evCols2 = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'events'"
  );
  if (evCols2.length > 0 && !new Set(evCols2.map(c => c.column_name)).has('child_hub_id')) {
    await adapter.exec("ALTER TABLE events ADD COLUMN child_hub_id TEXT");
  }
  // CGLAB-183 task 3 added reporting bookkeeping to tables task 1 and task 2
  // created. CREATE TABLE IF NOT EXISTS never adds a column to a table that
  // already exists, so a hub whose database was made by an earlier commit
  // throws on every progress path — and on the parent that happens inside the
  // /deliver transaction, taking the child's whole delivery batch with it.
  for (const [table, column, ddl] of [
    // users.name — hubs that predate the display-name fix have a users table
    // without it, and those are precisely the ones with users already in them.
    // (BUG f44b1128 / CGLAB-354.)
    ['users', 'name', 'name TEXT'],
    ['flow_dispatches', 'definition_json', 'definition_json TEXT'],
    ['upgrade_dispatch_targets', 'seq', 'seq INTEGER NOT NULL DEFAULT 0'],
    ['upgrade_dispatch_targets', 'cancel_attempts', 'cancel_attempts INTEGER NOT NULL DEFAULT 0'],
    ['upgrade_dispatch_fanout', 'reported_seq', 'reported_seq INTEGER NOT NULL DEFAULT 0'],
    ['upgrade_dispatch_fanout', 'reported_json', 'reported_json TEXT'],
    // How often an installation's sessions sent a host data (2026-11-02).
    ['airlock_learning_reports', 'upload_hits', 'upload_hits INTEGER NOT NULL DEFAULT 0'],
    // What the installation's import knew of a host (2026-11-02).
    ['airlock_learning_reports', 'context_json', 'context_json TEXT'],
    // GH-433: actor_kind discriminator ('human' | 'automation' | 'factory').
    ['events', 'actor_kind', "actor_kind TEXT NOT NULL DEFAULT 'human'"],
    ['receipts', 'actor_kind', "actor_kind TEXT NOT NULL DEFAULT 'human'"],
  ] as const) {
    // Scope the probe to `public`. information_schema.columns spans every
    // schema the role can see, so an unrelated application's `users.name`
    // living in another schema of the same database would satisfy this check
    // and silently skip the ALTER — leaving /auth/me querying a column that
    // does not exist. `users` is the most collision-prone table name there is,
    // and the rest of this file already filters by schema.
    const cols = await adapter.all<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [table],
    );
    if (cols.length > 0 && !new Set(cols.map(c => c.column_name)).has(column)) {
      // IF NOT EXISTS, because probe-then-ALTER is not atomic and the hub runs
      // more than one task. On a rolling deploy they boot together, both see
      // the column missing, and the loser's ALTER used to abort its startup
      // with 'column already exists' — a crash-looping deploy on the very
      // release that introduces a column. Verified against Postgres 16.
      await adapter.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${ddl}`);
    }
  }

  const rdCols0 = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'rollups_daily'"
  );
  if (rdCols0.length > 0 && !new Set(rdCols0.map(c => c.column_name)).has('child_hub_id')) {
    await adapter.exec("ALTER TABLE rollups_daily ADD COLUMN child_hub_id TEXT NOT NULL DEFAULT ''");
    await adapter.exec("ALTER TABLE rollups_daily DROP CONSTRAINT IF EXISTS rollups_daily_pkey");
    await adapter.exec("ALTER TABLE rollups_daily ADD PRIMARY KEY (org_id, child_hub_id, user_key, day)");
  }
  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_rollups_child ON rollups_daily(org_id, child_hub_id, day)");
  // flows.source gains 'parent' (CGLAB-182). An inline single-column CHECK gets
  // a deterministic name from Postgres — <table>_<column>_check — so it can be
  // dropped and re-added by name without inspecting the catalog.
  //
  // Wrapped because this must not be able to stop a boot: on a fresh database
  // the schema block above already created the three-value constraint, so this
  // is a no-op, and pg-mem (used by the parity tests) does not implement ALTER
  // TABLE ... DROP CONSTRAINT at all. A real upgraded Postgres is the only case
  // where it does work, which is exactly the case that needs it.
  try {
    await adapter.exec('ALTER TABLE flows DROP CONSTRAINT IF EXISTS flows_source_check');
    await adapter.exec(
      "ALTER TABLE flows ADD CONSTRAINT flows_source_check CHECK (source IN ('hub','community','parent'))",
    );
  } catch {
    // Backend cannot alter constraints (pg-mem). The schema block's definition
    // stands, which on any database this applies to is already correct.
  }

  // Filtering the event stream by originating hub (CGLAB-184).
  await adapter.exec("DROP INDEX IF EXISTS idx_events_org_child_time");
  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_events_org_childnorm_time ON events(org_id, COALESCE(child_hub_id, ''), occurred_at)");

  await migrateIdentityCodingColumns(adapter);

  const rdCols = await adapter.all<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'rollups_daily'`
  );
  const rdHave = new Set(rdCols.map(c => c.column_name));
  // IF NOT EXISTS on every one of these: probe-then-ALTER is not atomic and the
  // hub runs more than one task, so on a rolling deploy both boot together and
  // the loser's ALTER used to abort its startup with 'column already exists' —
  // a crash-looping deploy on the very release that introduces a column. Same
  // reason as the generic loop above (BUG f44b1128).
  if (!rdHave.has('prs_opened')) await adapter.exec("ALTER TABLE rollups_daily ADD COLUMN IF NOT EXISTS prs_opened INTEGER NOT NULL DEFAULT 0");
  // CGLAB-613: flow-adherence counters. NOT NULL DEFAULT 0 keeps existing rows
  // out of both sides of the score.
  if (!rdHave.has('transitions_judged')) await adapter.exec("ALTER TABLE rollups_daily ADD COLUMN IF NOT EXISTS transitions_judged INTEGER NOT NULL DEFAULT 0");
  if (!rdHave.has('transitions_compliant')) await adapter.exec("ALTER TABLE rollups_daily ADD COLUMN IF NOT EXISTS transitions_compliant INTEGER NOT NULL DEFAULT 0");

  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_events_remote_time ON events(org_id, remote_url, occurred_at)");
  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_events_item_type_time ON events(org_id, item_type, occurred_at)");
  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_events_external_id ON events(org_id, external_id)");
  await adapter.exec("CREATE INDEX IF NOT EXISTS idx_rollups_org_day_user ON rollups_daily(org_id, day, user_key)");

  // BUG ab9b39d3: backs the Admin -> Flows lookup of the latest remote_url per
  // project. GH-389 (BUG 0a4eb1d6): a card's steps and closes, by card, for the
  // usage overview. Both on the events ingestion table, so built CONCURRENTLY:
  // see ensureEventsIndexConcurrently.
  await ensureEventsIndexConcurrently(adapter, 'idx_events_org_project_time', 'events(org_id, project_id, occurred_at)');
  await ensureEventsIndexConcurrently(adapter, 'idx_events_org_item_type', 'events(org_id, item_id, type)');
  await ensureEventsIndexConcurrently(adapter, 'idx_events_org_actor_kind', 'events(org_id, actor_kind, occurred_at)');

  // Canonicalise events.remote_url so the projects filter in the hub UI
  // doesn't show duplicates for repos expressed as ssh / https / with-or-
  // without-.git. Idempotent — already-canonical rows are skipped.
  {
    const distinct = await adapter.all<{ remote_url: string }>(
      "SELECT DISTINCT remote_url FROM events WHERE remote_url IS NOT NULL AND remote_url <> ''"
    );
    for (const { remote_url } of distinct) {
      const canonical = sanitizeRemoteUrl(remote_url);
      if (canonical !== remote_url) {
        await adapter.run(
          "UPDATE events SET remote_url = ? WHERE remote_url = ?",
          [canonical, remote_url],
        );
      }
    }
  }

  // PR-event remote_url backfill (see backfillPrEventRemoteUrls).
  await backfillPrEventRemoteUrls(adapter);

  // upgrade_directives audit columns — Story 5 of EPIC 541c12b3.
  const udCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='upgrade_directives'"
  );
  const udHave = new Set(udCols.map(c => c.column_name));
  if (udCols.length > 0) {
    if (!udHave.has('created_by_email')) await adapter.exec("ALTER TABLE upgrade_directives ADD COLUMN created_by_email TEXT");
    if (!udHave.has('request_ip'))      await adapter.exec("ALTER TABLE upgrade_directives ADD COLUMN request_ip TEXT");
  }

  // installations.agenfk_version + agenfk_version_updated_at — Story 7 of EPIC 541c12b3.
  const instCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='installations'"
  );
  const instHave = new Set(instCols.map(c => c.column_name));
  if (!instHave.has('agenfk_version')) await adapter.exec("ALTER TABLE installations ADD COLUMN agenfk_version TEXT");
  if (!instHave.has('agenfk_version_updated_at')) await adapter.exec("ALTER TABLE installations ADD COLUMN agenfk_version_updated_at TIMESTAMPTZ");

  // installations retirement columns — CGLAB-64. See the sqlite adapter for rationale.
  if (!instHave.has('retired_at')) await adapter.exec("ALTER TABLE installations ADD COLUMN retired_at TIMESTAMPTZ");
  if (!instHave.has('retired_by_user_id')) await adapter.exec("ALTER TABLE installations ADD COLUMN retired_by_user_id TEXT");
  if (!instHave.has('retired_by_email')) await adapter.exec("ALTER TABLE installations ADD COLUMN retired_by_email TEXT");

  // api_keys columns added when binding installation identity to magic-link tokens.
  const akCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='api_keys'"
  );
  const akHave = new Set(akCols.map(c => c.column_name));
  // user_key_merges.reverted_at — BUG 098f8ba7.
  const ukmCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'user_key_merges'",
  );
  if (ukmCols.length > 0 && !new Set(ukmCols.map(c => c.column_name)).has('reverted_at')) {
    await adapter.exec("ALTER TABLE user_key_merges ADD COLUMN reverted_at TIMESTAMPTZ");
  }

  // device_codes identity columns — BUG 159360db. See the sqlite adapter.
  const dcCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'device_codes'",
  );
  const dcHave = new Set(dcCols.map(c => c.column_name));
  if (dcCols.length > 0) {
    if (!dcHave.has('installation_id')) await adapter.exec("ALTER TABLE device_codes ADD COLUMN installation_id TEXT");
    if (!dcHave.has('os_user'))         await adapter.exec("ALTER TABLE device_codes ADD COLUMN os_user TEXT");
    if (!dcHave.has('git_name'))        await adapter.exec("ALTER TABLE device_codes ADD COLUMN git_name TEXT");
    if (!dcHave.has('git_email'))       await adapter.exec("ALTER TABLE device_codes ADD COLUMN git_email TEXT");
    if (!dcHave.has('approved_by'))     await adapter.exec("ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS approved_by TEXT");
    if (!dcHave.has('consumed_at'))     await adapter.exec("ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ");
  }

  if (!akHave.has('installation_id')) await adapter.exec("ALTER TABLE api_keys ADD COLUMN installation_id TEXT");
  if (!akHave.has('os_user'))         await adapter.exec("ALTER TABLE api_keys ADD COLUMN os_user TEXT");
  if (!akHave.has('git_name'))        await adapter.exec("ALTER TABLE api_keys ADD COLUMN git_name TEXT");
  if (!akHave.has('git_email'))       await adapter.exec("ALTER TABLE api_keys ADD COLUMN git_email TEXT");
  if (!akHave.has('user_id'))         await adapter.exec("ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id TEXT");
  if (!akHave.has('expires_at'))      await adapter.exec("ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ");
  const apiKeysUserIndex = 'CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (org_id, user_id)';
  try { await adapter.exec(apiKeysUserIndex); }
  catch {
    // Two hub tasks starting together can race on the catalog; a retry sees the index.
    await adapter.exec(apiKeysUserIndex);
  }

  // auth_config.google_hosted_domains: the Workspace domains a Google sign-in's
  // hd claim must match (INFRA-463, phase 0).
  // IF NOT EXISTS on the INFRA-463 columns: a deploy starts two tasks at once,
  // and the one whose probe ran before the other's ALTER must not fail its boot.
  const acCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='auth_config'"
  );
  const acHave = new Set(acCols.map(c => c.column_name));
  if (!acHave.has('google_hosted_domains')) {
    await adapter.exec("ALTER TABLE auth_config ADD COLUMN IF NOT EXISTS google_hosted_domains TEXT");
  }
  // auth_config.join_mode and entra_required_role (INFRA-463, phase 1a).
  if (!acHave.has('join_mode')) {
    await adapter.exec("ALTER TABLE auth_config ADD COLUMN IF NOT EXISTS join_mode TEXT NOT NULL DEFAULT 'off'");
  }
  if (!acHave.has('entra_required_role')) {
    await adapter.exec("ALTER TABLE auth_config ADD COLUMN IF NOT EXISTS entra_required_role TEXT");
  }
  // auth_config.self_enroll_ttl_days (INFRA-463, phase 2).
  if (!acHave.has('self_enroll_ttl_days')) {
    await adapter.exec("ALTER TABLE auth_config ADD COLUMN IF NOT EXISTS self_enroll_ttl_days INTEGER NOT NULL DEFAULT 30");
  }
  // Case-insensitive email uniqueness, as in db/sqlite.ts.
  const emailIndex = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email))';
  try { await adapter.exec(emailIndex); }
  catch {
    // Two starts building it together: the loser fails on the catalog once the
    // winner has committed. A second try then finds the index; real duplicates fail again.
    try { await adapter.exec(emailIndex); }
    catch (e: any) { console.warn(`[HUB] users: emails that differ only in case exist, case-insensitive uniqueness not enforced (${e?.message ?? e})`); }
  }
  // One row per provider identity, as in db/sqlite.ts.
  const subjectIndex = "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider_subject ON users (provider, provider_subject) WHERE provider_subject IS NOT NULL AND provider <> 'password'";
  try { await adapter.exec(subjectIndex); }
  catch {
    // Two starts building it together, as for the email index above.
    try { await adapter.exec(subjectIndex); }
    catch (e: any) { console.warn(`[HUB] users: duplicate provider subjects exist, provider subject uniqueness not enforced (${e?.message ?? e})`); }
  }
  // users.join_source, as in db/sqlite.ts.
  const userCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='users'"
  );
  if (!new Set(userCols.map(c => c.column_name)).has('join_source')) {
    await adapter.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS join_source TEXT");
  }

  // flows.org_available — org-available flag.
  const flowCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='flows'"
  );
  const flowHave = new Set(flowCols.map(c => c.column_name));
  if (!flowHave.has('org_available')) {
    await adapter.exec("ALTER TABLE flows ADD COLUMN org_available INTEGER NOT NULL DEFAULT 0");
    // One-time backfill: the flow currently set as org default is implicitly available.
    await adapter.exec("UPDATE flows SET org_available = 1 WHERE id IN (SELECT flow_id FROM flow_assignments WHERE scope = 'org')");
  }

  // service_tokens.expires_at / last_used_at — tokens an admin manages (GH-432).
  const stCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='service_tokens'",
  );
  const stHave = new Set(stCols.map(c => c.column_name));
  for (const col of ['expires_at', 'last_used_at']) {
    if (!stHave.has(col)) await adapter.exec(`ALTER TABLE service_tokens ADD COLUMN ${col} TEXT`);
  }

  // repo_settings.producer_mode — RFC-002 Amendment 1 (GH #289). See the
  // sqlite adapter. Existing rows take the DEFAULT, today's allowlist mode.
  const rsCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='repo_settings'",
  );
  if (rsCols.length > 0 && !new Set(rsCols.map(c => c.column_name)).has('producer_mode')) {
    await adapter.exec("ALTER TABLE repo_settings ADD COLUMN producer_mode TEXT NOT NULL DEFAULT 'listed' CHECK (producer_mode IN ('listed','all'))");
  }

  // flow_assignments multi-scope migration. PG can DROP / ADD CONSTRAINT in
  // place — simpler than the SQLite recreate dance.
  const faCols = await adapter.all<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='flow_assignments'",
  );
  const faHave = new Set(faCols.map(c => c.column_name));
  if (faCols.length > 0 && !faHave.has('target_id')) {
    await adapter.exec("ALTER TABLE flow_assignments ADD COLUMN target_id TEXT NOT NULL DEFAULT ''");
    await adapter.exec("ALTER TABLE flow_assignments DROP CONSTRAINT IF EXISTS flow_assignments_pkey");
    await adapter.exec("ALTER TABLE flow_assignments ADD PRIMARY KEY (org_id, scope, target_id)");
  }
}

export async function openPgDb(connectionString: string): Promise<HubDb> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Pool } = require('pg') as typeof import('pg');
  const pool = new Pool({ connectionString });
  // Probe the connection so we fail fast with a clear error rather than
  // surfacing the failure on the first query.
  try {
    const client = await pool.connect();
    client.release();
  } catch (err) {
    await pool.end().catch(() => {});
    throw new Error(`Cannot connect to Postgres at ${redactDsn(connectionString)}: ${(err as Error).message}`);
  }
  const state: PgState = { pool };
  const adapter = new PgAdapter(state);
  await bootstrap(adapter);
  return adapter;
}

/** Test-only entry point: spin up an in-process pg-mem instance. */
/**
 * Test-only: build an adapter over an arbitrary pool-shaped object, so the
 * transaction ROUTING can be asserted directly. Proving isolation through
 * pg-mem would not be faithful — it is one in-memory database with no
 * per-connection snapshot.
 */
export function __createPgAdapterForTest(pool: unknown): HubDb {
  return new PgAdapter({ pool: pool as Pool });
}

/**
 * Test-only: run the migrations again on an open database, as a restart does
 * on a hub that already has its tables. CREATE TABLE IF NOT EXISTS never adds
 * a column there; only this path shows whether an ALTER does. The schema
 * itself is left out because pg-mem cannot run it a second time.
 */
export async function __migrateForTest(adapter: HubDb): Promise<void> {
  await migrate(adapter);
}

export async function openPgMemDb(): Promise<HubDb> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb, DataType } = require('pg-mem') as typeof import('pg-mem');
  const memDb = newDb({ autoCreateForeignKeyIndices: true });
  registerPgMemPolyfills(memDb, DataType);
  const { Pool } = memDb.adapters.createPg();
  const pool = new Pool() as unknown as Pool;
  const state: PgState = { pool };
  const adapter = new PgAdapter(state);
  await bootstrap(adapter);
  return adapter;
}

/**
 * pg-mem ships only a small subset of Postgres' native functions. Register the
 * ones the hub's call-site SQL needs (after dialect translation) so the same
 * queries that run on real PG also run under pg-mem in tests.
 */
function registerPgMemPolyfills(memDb: any, DataType: any): void {
  // to_char(timestamptz, fmt) — the only patterns the hub emits are
  // 'YYYY-MM-DD' and 'YYYY-MM-DD"T"HH24":00"'. Implement them straight rather
  // than parsing arbitrary PG format strings.
  const toChar = (ts: Date, fmt: string): string => {
    const d = ts instanceof Date ? ts : new Date(ts);
    const Y = d.getUTCFullYear().toString().padStart(4, '0');
    const M = (d.getUTCMonth() + 1).toString().padStart(2, '0');
    const D = d.getUTCDate().toString().padStart(2, '0');
    const H = d.getUTCHours().toString().padStart(2, '0');
    if (fmt === 'YYYY-MM-DD') return `${Y}-${M}-${D}`;
    if (fmt === 'YYYY-MM-DD"T"HH24":00"') return `${Y}-${M}-${D}T${H}:00`;
    return d.toISOString();
  };
  memDb.public.registerFunction({
    name: 'to_char',
    args: [DataType.timestamptz, DataType.text],
    returns: DataType.text,
    implementation: toChar,
    impure: false,
  });
  // timezone('UTC', timestamptz) — the dialect wraps every day/hour key in it.
  // Real Postgres returns the UTC wall-clock `timestamp` (no zone); pg-mem has
  // no session zone and the to_char above already formats in UTC, so the
  // instant passes through unchanged. Only right for 'UTC' and only inside
  // to_char: any other zone is refused rather than silently passed through.
  memDb.public.registerFunction({
    name: 'timezone',
    args: [DataType.text, DataType.timestamptz],
    returns: DataType.timestamptz,
    implementation: (zone: string, ts: Date) => {
      if (zone !== 'UTC') throw new Error(`pg-mem polyfill: timezone('${zone}', ...) is not supported, only 'UTC'`);
      return ts;
    },
    impure: false,
  });
  // jsonb_extract_path_text(jsonb, VARIADIC text[]) — pg-mem doesn't ship this,
  // so we register one variant per arity the hub actually emits (2 and 4).
  const extractPath = (jb: any, ...keys: string[]): string | null => {
    let cur: any = jb;
    for (const k of keys) {
      if (cur == null) return null;
      // pg-mem hands us already-parsed JSON for jsonb columns
      if (Array.isArray(cur)) {
        const idx = Number(k);
        cur = Number.isFinite(idx) ? cur[idx] : undefined;
      } else if (typeof cur === 'object') {
        cur = cur[k];
      } else {
        return null;
      }
    }
    if (cur == null) return null;
    return typeof cur === 'string' ? cur : String(cur);
  };
  for (let arity = 1; arity <= 6; arity++) {
    memDb.public.registerFunction({
      name: 'jsonb_extract_path_text',
      args: [DataType.jsonb, ...Array(arity).fill(DataType.text)],
      returns: DataType.text,
      implementation: extractPath,
      impure: false,
    });
  }
  // pg-mem's interval addition support is patchy. Implement it as a
  // string-arg function: timestamptz + (text)::interval where text is "+N
  // minutes" or "-N minutes". The hub only uses minute-shifts.
  memDb.public.registerOperator?.({
    operator: '+',
    left: DataType.timestamptz,
    right: DataType.text,
    returns: DataType.timestamptz,
    implementation: (ts: Date, intervalText: string) => {
      const m = /^([+-]?\d+)\s+minutes?$/i.exec(String(intervalText).trim());
      if (!m) return ts;
      const minutes = Number(m[1]);
      return new Date(ts.getTime() + minutes * 60_000);
    },
  });
}

function redactDsn(dsn: string): string {
  // postgres://user:pass@host:port/db → postgres://user:***@host:port/db
  return dsn.replace(/(:\/\/[^:@/]+:)[^@/]+(@)/, '$1***$2');
}
