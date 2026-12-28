import { Router, Request, Response } from 'express';
import { SEMVER_TAG_RE } from '../util/semver.js';
import { dropUsage, usageTrustedFrom } from '../services/unfixedUsage.js';
import { forwardEvents } from '../services/federation/forwarding.js';
import { recomputeBackdatedDays, utcDayOf } from '../rollup.js';
import { HubServerContext } from '../server.js';
import { requireApiKey } from '../auth/apiKey.js';
import { upsertInstallation } from '../services/installations.js';
import { recordAirlockApplied, recordAirlockDecision, recordAirlockRefused, reportTimeOf } from '../services/airlock.js';
import { recordAirlockLearningProposal } from '../services/airlockLearning.js';
import { isAirlockDatasetEvent, recordAirlockDataset } from '../services/airlockDataset.js';
import { HubEvent } from '@agenfk/core';
import { userKeyFor } from '../util/userKey.js';
import { canonicalOccurredAt } from '../util/occurredAt.js';
import { loadAliasMap, resolveAliasKey } from '../util/userKeyAlias.js';
import { isEmailShapedKey } from '../util/userKey.js';
import { isOnboardingKeyLabel } from '../util/keyLabel.js';



/**
 * The hostname this request actually arrived on: the Host header, which the
 * proxy preserves. X-Forwarded-Host is NOT read - the production ALB never sets
 * it, so every hop in it, first or last, was written by the client, and a
 * repoint report could name the target host without having reached it.
 */
function requestHost(req: Request): string | null {
  const host = (req.headers.host as string | undefined) || null;
  if (!host) return null;
  // Parsed, not split on ':' - an IPv6 literal ("[::1]:4000") is all colons.
  // Same normalisation as the campaign's allowed_host (URL.hostname).
  try { return new URL(`http://${host}`).hostname.toLowerCase(); } catch { return null; }
}

export { sanitizeRemoteUrl } from '../util/remoteUrl.js';
import { sanitizeRemoteUrl, remoteUrlFromRepo } from '../util/remoteUrl.js';
import { asyncRoute } from '../util/asyncRoute.js';


/**
 * Per-event rejection reasons reported in the /v1/events response (CGLAB-117).
 * The 31 Aug 2026 incident showed that a bare `rejected` counter leaves both
 * sides blind to WHICH events were lost — the flusher deletes the batch on any
 * 200, so rejected events otherwise vanish with no trace on either side.
 * Backward compatible: the legacy counters are unchanged and this field is
 * purely additive; old spokes ignore it.
 */
export type EventRejectionReason = 'invalid' | 'org_mismatch' | 'foreign_installation' | 'hidden_user' | 'future_dated';
export interface EventRejection {
  /** Best-effort: null when the event had no usable eventId (often why it is invalid). */
  eventId: string | null;
  reason: EventRejectionReason;
}

function isValidEvent(e: any): e is HubEvent {
  return (
    e &&
    typeof e.eventId === 'string' && e.eventId.length > 0 &&
    typeof e.installationId === 'string' &&
    typeof e.orgId === 'string' &&
    // A time that parses (GH-391): one that does not would sort and filter
    // differently on SQLite (text) and Postgres (instants), and on Postgres it
    // failed the whole batch's insert.
    canonicalOccurredAt(e.occurredAt) !== null &&
    typeof e.type === 'string' &&
    e.actor && typeof e.actor.osUser === 'string' &&
    typeof e.payload === 'object'
  );
}

/**
 * Give an unbound key the single machine it is demonstrably running on
 * (BUG bb27c0aa).
 *
 * Two guards are in the UPDATE itself, not in JavaScript, because they are the
 * ones a concurrent batch could invalidate between checking and acting: the key
 * must still be unbound, and the machine must have no other live bound key (if
 * it has one it already receives directives, and a second binding adds ambiguity
 * for no gain). Deciding them inside one statement removes the check-then-act
 * window rather than narrowing it.
 *
 * ELIGIBILITY is the third guard and stays in `isOnboardingKeyLabel`: the label
 * cannot change under us, and that predicate is the same one
 * POST /v1/admin/api-keys uses to refuse manufacturing such a label.
 */
async function selfBindUnboundKey(
  ctx: HubServerContext,
  orgId: string,
  tokenHash: string,
  installations: ReadonlySet<string>,
): Promise<void> {
  if (installations.size !== 1) return;
  const only = [...installations][0];

  const key = await ctx.db.get<{ label: string | null }>(
    'SELECT label FROM api_keys WHERE token_hash = ? AND org_id = ? AND installation_id IS NULL',
    [tokenHash, orgId],
  );
  if (!key || !isOnboardingKeyLabel(key.label)) return;

  const result = await ctx.db.run(
    `UPDATE api_keys
        SET installation_id = ?
      WHERE token_hash = ? AND org_id = ? AND installation_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM api_keys other
           WHERE other.org_id = ? AND other.installation_id = ? AND other.revoked_at IS NULL
        )`,
    [only, tokenHash, orgId, orgId, only],
  );
  if (result.changes > 0) {
    console.log(`[HUB] Bound api key ${tokenHash.slice(0, 8)} to installation ${only} on first report.`);
  }
}

const INSERT_EVENT_SQL = `
  INSERT OR IGNORE INTO events
  (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, project_id, item_id, item_type, remote_url, item_title, external_id, reporting_version, payload)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export function eventsRouter(ctx: HubServerContext): Router {
  const router = Router();
  const requireKey = requireApiKey(ctx.db);

  router.get('/ping', requireKey, (req: Request, res: Response) => {
    // installationId: the machine a bound key belongs to (null for an org-wide
    // key). `agenfk hub deadletter requeue` checks it before resending (#223):
    // a bound key refuses every event from any other installation.
    res.json({ ok: true, orgId: req.hubApiKey!.orgId, installationId: req.hubApiKey!.installationId ?? null });
  });

  // Fleet poll endpoint (Story 2 of EPIC 541c12b3 — remote upgrade).
  // Returns the oldest pending upgrade directive whose target row matches
  // the calling installation, or 204 if none. The caller (Story 3 client)
  // decides whether to act on it; the hub does NOT transition state here —
  // it waits for the corresponding `fleet:upgrade:*` event in /v1/events.
  router.get('/upgrade-directive', requireKey, asyncRoute(async (req: Request, res: Response) => {
    const installationId = req.hubApiKey!.installationId;
    if (!installationId) {
      return res.status(204).end();
    }
    const row = await ctx.db.get<{
      directive_id: string; target_version: string; created_at: string;
    }>(
      `SELECT d.id AS directive_id, d.target_version, d.created_at
       FROM upgrade_directive_targets t
       JOIN upgrade_directives d ON d.id = t.directive_id
       WHERE t.installation_id = ? AND d.org_id = ?
         AND t.state = 'pending'
       ORDER BY d.created_at ASC
       LIMIT 1`,
      [installationId, req.hubApiKey!.orgId],
    );
    if (!row) return res.status(204).end();
    res.json({
      directiveId: row.directive_id,
      targetVersion: row.target_version,
      issuedAt: row.created_at,
    });
  }));

  // Repoint directive (CGLAB-66). Same shape as /upgrade-directive: keyed off
  // the api_key's installation binding, so a legacy org-wide key gets nothing —
  // it cannot be attributed to a machine and therefore cannot be tracked to a
  // confirmed move.
  router.get('/repoint-directive', requireKey, asyncRoute(async (req: Request, res: Response) => {
    const installationId = req.hubApiKey!.installationId;
    if (!installationId) return res.status(204).end();
    // A hidden person's events are dropped at ingest, so such an install would
    // rewrite hub.json and report forever without ever completing — excluded via
    // LEFT JOIN + IS NULL, the same idiom as the installations list (NOT EXISTS
    // with an outer alias is not portable to both backends).
    //
    // Newest campaign, matching what GET /v1/admin/repoint reports. Serving the
    // oldest would have clients confirming one campaign while the board watched
    // another, showing 100% pending with no explanation.
    const row = await ctx.db.get<{ id: string; target_url: string; allowed_host: string; created_at: string }>(
      `SELECT c.id, c.target_url, c.allowed_host, c.created_at
         FROM repoint_campaign_targets t
         JOIN repoint_campaigns c ON c.id = t.campaign_id
         JOIN installations i ON i.id = t.installation_id
         LEFT JOIN hidden_users h ON h.org_id = i.org_id AND h.user_key = lower(i.git_email)
        WHERE t.installation_id = ? AND c.org_id = ?
          AND c.closed_at IS NULL
          AND h.user_key IS NULL
          AND t.state IN ('pending', 'blocked_by_env', 'failed')
        ORDER BY c.created_at DESC
        LIMIT 1`,
      [installationId, req.hubApiKey!.orgId],
    );
    if (!row) return res.status(204).end();
    res.json({
      campaignId: row.id,
      targetUrl: row.target_url,
      allowedHost: row.allowed_host,
      issuedAt: row.created_at,
    });
  }));

  // Hard ceiling on events processed in a single /v1/events transaction.
  const MAX_EVENTS_PER_BATCH = 500;

  router.post('/events', requireKey, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.hubApiKey!.orgId;
    // An installation-bound key may only post events for its OWN installation.
    // Without this, any org key could stamp fleet:upgrade:* state or running
    // versions for another installation (BOLA). Legacy org-wide keys (null
    // installation_id) are exempt for backward compatibility. (Security: bug a7a448dc.)
    const keyInstallation = req.hubApiKey!.installationId ?? null;
    const installationFromHeader = (req.headers['x-installation-id'] as string | undefined) ?? null;
    const headerVerRaw = (req.headers['x-agenfk-version'] as string | undefined) ?? null;
    const agenfkVersion = headerVerRaw && SEMVER_TAG_RE.test(headerVerRaw) ? headerVerRaw : null;
    const keepUsage = usageTrustedFrom(agenfkVersion);
    const body = req.body;
    const events: any[] = Array.isArray(body?.events) ? body.events : [];
    if (events.length === 0) {
      return res.status(400).json({ error: 'Body must contain a non-empty events array' });
    }
    // Bound the per-batch work: a single 10MB body could otherwise carry
    // thousands of events processed inside one SQLite transaction, blocking
    // every other writer (write-amplification DoS). (Security: bug 035a4736.)
    if (events.length > MAX_EVENTS_PER_BATCH) {
      return res.status(413).json({ error: `Too many events in one batch (max ${MAX_EVENTS_PER_BATCH})` });
    }

    const now = new Date().toISOString();
    let ingested = 0;
    let skipped = 0;
    let rejected = 0;
    let hiddenDropped = 0;
    const seenInstallations = new Set<string>();
    // Events kept locally, queued for the parent after the transaction. This
    // hub is a child only when it has a parent binding; on a standalone hub
    // forwardEvents is a no-op and nothing is queued.
    const forwardable: Array<Record<string, unknown>> = [];
    const rejections: EventRejection[] = [];
    // Airlock decisions stored in this batch, projected after the transaction.
    const airlockDecisions: Array<{ e: HubEvent; userKey: string }> = [];
    // Airlock learning proposals stored in this batch (TEL-3), projected after it too.
    const airlockProposals: HubEvent[] = [];
    // Airlock dataset rows and labels in this batch (DS-2), kept after it - or dropped.
    const airlockDataset: Array<{ e: HubEvent; userKey: string }> = [];
    // Days of the events actually stored (not skipped, not refused), for the
    // backdated rollup repair after the transaction (#223).
    const ingestedDays = new Set<string>();
    // Best-effort eventId for events that fail isValidEvent: they may lack it
    // entirely, which is often the very reason they are invalid.
    const eventIdOf = (ev: any): string | null =>
      ev && typeof ev.eventId === 'string' && ev.eventId.length > 0 ? ev.eventId : null;

    // CGLAB-31: people hidden by an admin stop emitting go-forward data.
    // Load the org's hidden user_keys once per batch; events whose user_key
    // is hidden are dropped BEFORE the event insert AND before the
    // installations upsert, so a hidden install cannot resurrect via the
    // events stream. Historical rows already in the DB are untouched.
    const hiddenRows = await ctx.db.all<{ user_key: string }>(
      'SELECT user_key FROM hidden_users WHERE org_id = ?',
      [orgId],
    );
    const hiddenUserKeys = new Set(hiddenRows.map(r => r.user_key));

    // CGLAB-72: an identity merged away must not come back. The liveness guard
    // only refuses a merge while the machine is active, so one dormant past the
    // window can wake and re-derive its old key; resolving through the alias map
    // lands it on the merged identity instead of starting a second one. Loaded
    // once per batch, like the hidden set above.
    const aliasMap = await loadAliasMap(ctx.db, orgId);
    const keyMemberEmail = req.hubApiKey!.memberEmail ?? null;
    const keyMemberUserId = req.hubApiKey!.userId ?? null;
    // Only admin-authored merges (not member:* auto-aliases) may remap a
    // verified member email, so one member's auto-alias can never capture
    // another member's identity. Also pre-load org member emails and the
    // member's current auto-alias count (capped at 5 per member).
    const MAX_AUTO_ALIASES_PER_MEMBER = 5;
    let adminAliasMap: Map<string, string> | null = null;
    let orgMemberEmails: Set<string> | null = null;
    let memberAutoAliasCount = 0;
    // Emails already decided this batch (claimed or aliased): one lookup each.
    const aliasDecided = new Set<string>();
    if (keyMemberEmail && keyMemberUserId) {
      const adminAliasRows = await ctx.db.all<{ alias_key: string; canonical_key: string }>(
        "SELECT alias_key, canonical_key FROM user_key_aliases WHERE org_id = ? AND merge_id NOT LIKE 'member:%'",
        [orgId],
      );
      adminAliasMap = new Map(adminAliasRows.map(r => [r.alias_key, r.canonical_key]));
      const memberRows = await ctx.db.all<{ email: string }>(
        'SELECT email FROM users WHERE org_id = ?',
        [orgId],
      );
      orgMemberEmails = new Set(memberRows.map(r => r.email.trim().toLowerCase()));
      const cnt = await ctx.db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM user_key_aliases WHERE org_id = ? AND merge_id = ?',
        [orgId, `member:${keyMemberUserId}`],
      );
      memberAutoAliasCount = Number(cnt?.n ?? 0);
    }

    // installations.id is a GLOBAL primary key and admin-issued keys are UNBOUND
    // by default, so the per-event binding check below does not fire for them.
    // Without this, an org-A key could name an org-B installation id: the event
    // would be stored against it and the upsert's ON CONFLICT(id) would overwrite
    // that tenant's identity fields — which feed their suggestions, merges,
    // retirement and upgrade targeting. Resolved once per batch. (CGLAB-75.)
    const claimedInstalls = [...new Set(
      events.filter(isValidEvent).map((e: HubEvent) => e.installationId).filter(Boolean),
    )];
    const foreignInstalls = new Set<string>();
    if (claimedInstalls.length > 0) {
      const placeholders = claimedInstalls.map(() => '?').join(',');
      const rows = await ctx.db.all<{ id: string }>(
        `SELECT id FROM installations WHERE org_id <> ? AND id IN (${placeholders})`,
        [orgId, ...claimedInstalls],
      );
      for (const r of rows) foreignInstalls.add(r.id);
    }

    // An installation id is machine-local and is NEVER regenerated, so a machine
    // re-onboarded into a different org keeps its id while the installations row
    // still names the old one. Rejecting those events would destroy them: the
    // flusher deletes a batch on any 200, so a legitimate tenant would lose data
    // silently and permanently.
    //
    // A BOUND key is the proof that separates a move from the attack. Binding
    // happens only when an ADMIN of this org approves this exact machine, and a
    // bound key can name no other installation (checked per event below). So the
    // machine comes with us, and its row is repointed once per batch. An unbound
    // org-wide key proves nothing about any particular machine and is still
    // refused. (CGLAB-75 / CGLAB-76 follow-up.)
    //
    // DELIBERATE TRADE-OFF, stated because it weakens tenant isolation: an admin
    // of org-B who approves a machine presenting org-A's installation id moves
    // that row OUT of org-A, which loses it from its fleet along with its
    // identity fields. Org-A keeps every event it already stored — those carry
    // their own org_id — but future ones follow the machine. We accept that
    // because the alternative is destroying a legitimately-moved machine's data,
    // and because claiming a foreign id still requires an admin of the receiving
    // org to approve an onboarding. The remaining gap is the unbound case above:
    // a genuinely-moved machine whose org issued only org-wide keys is still
    // refused, now loudly rather than silently.
    // Only admin-issued / non-member-bound keys may adopt a foreign org's
    // installation row (CGLAB-75 / Phase 2 self-enrollment boundary).
    if (keyInstallation && !keyMemberUserId && foreignInstalls.has(keyInstallation)) {
      const moved = await ctx.db.run(
        'UPDATE installations SET org_id = ? WHERE id = ? AND org_id <> ?',
        [orgId, keyInstallation, orgId],
      );
      if (moved.changes > 0) {
        foreignInstalls.delete(keyInstallation);
        console.log(
          `[HUB] Installation ${keyInstallation} adopted into org ${orgId}: its key is bound to it, `
          + 'so an admin of that org onboarded this machine.',
        );
      } else {
        // Zero rows changed does NOT mean "still foreign". Two batches in
        // flight both snapshot the foreign set before either UPDATE commits;
        // the first adopts, and the second's UPDATE matches nothing because the
        // org already moved. Treating that as a refusal rejects the whole second
        // batch, which the client then deletes — the silent loss this path
        // exists to remove, inside the window it targets. Re-read instead.
        const current = await ctx.db.get<{ org_id: string }>(
          'SELECT org_id FROM installations WHERE id = ?', [keyInstallation],
        );
        if (current?.org_id === orgId) foreignInstalls.delete(keyInstallation);
      }
    }

    await ctx.db.transaction(async () => {
      for (const e of events) {
        if (!isValidEvent(e)) { rejected++; rejections.push({ eventId: eventIdOf(e), reason: 'invalid' }); continue; }
        // Stored in one form, so both databases order and window it alike (GH-391).
        e.occurredAt = canonicalOccurredAt(e.occurredAt)!;
        // The tenancy watermark: the event's org must match the token's org.
        if (e.orgId !== orgId) { rejected++; rejections.push({ eventId: e.eventId, reason: 'org_mismatch' }); continue; }
        if (keyInstallation && e.installationId !== keyInstallation) { rejected++; rejections.push({ eventId: e.eventId, reason: 'foreign_installation' }); continue; }
        if (foreignInstalls.has(e.installationId)) { rejected++; rejections.push({ eventId: e.eventId, reason: 'foreign_installation' }); continue; }
        // An Airlock report is ordered by its own time (HUB-2): one dated further ahead of
        // this hub's clock than the allowed skew would freeze every later report out.
        if ((e.type === 'airlock.policy-applied' || e.type === 'airlock.policy-refused') && !reportTimeOf(e.occurredAt)) {
          // It parsed (isValidEvent), so the only way to fail here is the skew.
          rejected++; rejections.push({ eventId: e.eventId, reason: 'future_dated' }); continue;
        }
        if (e.type === 'tokens.logged') { skipped++; continue; }
        // Resolve BEFORE the hidden check: hiding applies to the person, so a
        // merged-away key must not be a hole in the rule.
        // Phase 2 (INFRA-463): a member-bound key attributes events directly to
        // its verified member identity (only admin merges can remap it) and
        // records a different git email as a bounded alias only when the
        // member's own machines already sent events under it before enrollment.
        const userKey = keyMemberEmail
          ? resolveAliasKey(keyMemberEmail, adminAliasMap ?? new Map())
          : resolveAliasKey(userKeyFor(e.actor, e.installationId), aliasMap);
        if (hiddenUserKeys.has(userKey)) { hiddenDropped++; rejections.push({ eventId: e.eventId, reason: 'hidden_user' }); continue; }
        if (keyMemberEmail && keyMemberUserId && memberAutoAliasCount < MAX_AUTO_ALIASES_PER_MEMBER) {
          const gitEmailLower = e.actor.gitEmail?.trim().toLowerCase() ?? '';
          if (
            gitEmailLower
            && gitEmailLower !== userKey
            && isEmailShapedKey(gitEmailLower)
            && !aliasMap.has(gitEmailLower)
            && !orgMemberEmails?.has(gitEmailLower)
            && !hiddenUserKeys.has(gitEmailLower)
            && !aliasDecided.has(gitEmailLower)
          ) {
            aliasDecided.add(gitEmailLower);
            // Never claim an email already used by another installation or
            // historical events belonging to someone else in this org. The
            // member's own installations (any key they hold) do not count, so
            // their own history under their git email still earns the alias.
            // user_key is stored lowercased (userKeyFor), so it compares with
            // `=` and can use idx_events_user_time.
            const ownInstalls = `SELECT installation_id FROM api_keys WHERE org_id = ? AND user_id = ? AND installation_id IS NOT NULL`;
            const claimedElsewhere = await ctx.db.get<{ x: number }>(
              `SELECT 1 AS x FROM installations WHERE org_id = ? AND id <> ? AND lower(git_email) = ?
                  AND id NOT IN (${ownInstalls})
               UNION ALL
               SELECT 1 AS x FROM events WHERE org_id = ? AND user_key = ?
                  AND installation_id <> ? AND installation_id NOT IN (${ownInstalls})
               LIMIT 1`,
              [orgId, e.installationId, gitEmailLower, orgId, keyMemberUserId,
               orgId, gitEmailLower, e.installationId, orgId, keyMemberUserId],
            );
            // An address with no row anywhere is not evidence of ownership, and
            // neither is a shared domain: a member could name a contractor's, an
            // ex-member's or a colleague's address and own what an unbound key
            // later sends under it (PR #457 review). Events this key sends are the
            // member's whatever the alias, so the alias only exists to carry
            // pre-enrollment history: it needs events already keyed by that
            // address on the member's own machines, which only an admin-issued
            // key could have written.
            const ownHistory = claimedElsewhere ? null : await ctx.db.get<{ x: number }>(
              `SELECT 1 AS x FROM events WHERE org_id = ? AND user_key = ?
                  AND installation_id IN (${ownInstalls}) LIMIT 1`,
              [orgId, gitEmailLower, orgId, keyMemberUserId],
            );
            if (!claimedElsewhere && ownHistory) {
              const ins = await ctx.db.run(
                `INSERT INTO user_key_aliases (org_id, alias_key, canonical_key, merge_id)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(org_id, alias_key) DO NOTHING`,
                [orgId, gitEmailLower, userKey, `member:${keyMemberUserId}`],
              );
              if (ins.changes > 0) {
                aliasMap.set(gitEmailLower, userKey);
                memberAutoAliasCount++;
              }
            }
          }
        }
        // The Airlock dataset (DS-2): kept in its own bounded table while the org's
        // switch is on, after the transaction - never stored as an event, never
        // forwarded to a parent hub. Accepted either way, so the outbox lets it go.
        if (isAirlockDatasetEvent(e.type)) { airlockDataset.push({ e, userKey }); ingested++; continue; }
        // The installation row has to follow the identity too. The upsert below
        // COALESCEs the reported git_email over whatever is stored, so a machine
        // still configured with a merged-away address used to overwrite the
        // repoint the merge performed — leaving an inverted suggestion that
        // advised undoing the repair, and 400d when clicked. Only substitute an
        // email-shaped target: an osuser: canonical is not a git address.
        const reportedEmail = e.actor.gitEmail?.trim();
        if (reportedEmail) {
          const resolved = resolveAliasKey(reportedEmail.toLowerCase(), aliasMap);
          if (resolved !== reportedEmail.toLowerCase() && isEmailShapedKey(resolved)) {
            e.actor = { ...e.actor, gitEmail: resolved };
          }
        }
        seenInstallations.add(e.installationId);
        const itemType = (e as any).itemType
          ?? (e.payload && typeof (e.payload as any).itemType === 'string' ? (e.payload as any).itemType : null);
        // Sanitise the git remote URL for de-duplication in the projects filter.
        // - trim leading/trailing whitespace
        // - strip ALL whitespace + ASCII control characters (URLs never contain them)
        // - lowercase (GitHub paths are case-insensitive)
        // Without this, the hub UI shows the same repo as multiple chips when
        // different fleet machines store the URL with different casing or
        // accidental whitespace in their git config.
        const remoteUrlRaw = (e as any).remoteUrl ?? null;
        let remoteUrl = typeof remoteUrlRaw === 'string'
          ? sanitizeRemoteUrl(remoteUrlRaw)
          : remoteUrlRaw;
        // Prefer the emitter-resolved git remote; fall back to the repo the
        // agent declared in the payload (PR events) when it's absent. The
        // emitter resolves remoteUrl by shelling out `git remote get-url
        // origin`, which yields null when the project has no origin / projectRoot
        // — stranding the PR's repo inside the JSON blob and hiding it from the
        // remote_url project filter. Deriving from payload.repo lands the PR
        // event on the SAME chip as the repo's other events. (BUG 418ee7bd.)
        if (!remoteUrl) {
          const repo = e.payload && typeof (e.payload as any).repo === 'string'
            ? (e.payload as any).repo
            : null;
          const derived = repo ? remoteUrlFromRepo(repo) : null;
          if (derived) remoteUrl = sanitizeRemoteUrl(derived);
        }
        const itemTitle = (e as any).itemTitle
          ?? (e.payload && typeof (e.payload as any).title === 'string' ? (e.payload as any).title : null);
        const externalId = (e as any).externalId
          ?? (e.payload && typeof (e.payload as any).externalId === 'string' ? (e.payload as any).externalId : null);
        if (!keepUsage) dropUsage(e);
        const result = await ctx.db.run(INSERT_EVENT_SQL, [
          e.eventId, e.orgId, e.installationId, userKey, e.occurredAt, now,
          e.type, e.projectId ?? null, e.itemId ?? null, itemType, remoteUrl, itemTitle, externalId,
          agenfkVersion, // validated X-Agenfk-Version header (or null)
          JSON.stringify(e),
        ]);
        if (result.changes === 0) { skipped++; continue; }
        // Only events this hub actually KEPT are forwarded: a duplicate the
        // local insert ignored is not news for the parent either.
        forwardable.push({ ...e, userKey });
        ingested++;
        ingestedDays.add(utcDayOf(e.occurredAt));
        await upsertInstallation(ctx.db, e.orgId, {
          installationId: e.installationId,
          osUser: e.actor.osUser, gitName: e.actor.gitName, gitEmail: e.actor.gitEmail,
        }, now);

        // Repoint campaign reports (CGLAB-66) transition the matching target.
        //
        // `succeeded` is only believed when the report arrives ON the campaign's
        // target hostname. A client that repointed itself is by definition
        // talking to the new name, so a success claim delivered to the old one
        // proves nothing — and trusting it would let an admin drop a DNS name
        // that installations are still using. `blocked`/`failed` are reports of
        // NOT having moved, so they are accepted from either name.
        if (e.type === 'hub:repoint:succeeded'
          || e.type === 'hub:repoint:blocked'
          || e.type === 'hub:repoint:failed') {
          const campaignId = (e.payload as any)?.campaignId;
          // A legacy org-wide key is bound to no installation, so one holder
          // could otherwise post 'succeeded' for every install in the org: the
          // board would read drained and an admin would drop a DNS record the
          // whole fleet still needs. Such keys get no repoint directive either.
          if (!keyInstallation) {
            // fall through without transitioning anything
          } else if (typeof campaignId === 'string' && campaignId) {
            const campaign = await ctx.db.get<{ allowed_host: string }>(
              'SELECT allowed_host FROM repoint_campaigns WHERE id = ? AND org_id = ?',
              [campaignId, orgId],
            );
            if (campaign) {
              const arrivedOn = requestHost(req);
              const onTargetHost = !!arrivedOn && arrivedOn === String(campaign.allowed_host).toLowerCase();
              let nextState: string;
              let errorMessage: string | null;
              if (e.type === 'hub:repoint:succeeded') {
                nextState = onTargetHost ? 'succeeded' : 'pending';
                errorMessage = onTargetHost
                  ? null
                  : `Reported success but the report arrived on host "${arrivedOn ?? 'unknown'}", not "${campaign.allowed_host}".`;
              } else if (e.type === 'hub:repoint:blocked') {
                nextState = 'blocked_by_env';
                errorMessage = (e.payload as any)?.reason ?? 'Blocked';
              } else {
                nextState = 'failed';
                errorMessage = (e.payload as any)?.error ?? 'Failed';
              }
              // A proved success is terminal: late noise from a retrying agent
              // must not un-prove a machine that demonstrably moved.
              await ctx.db.run(
                `UPDATE repoint_campaign_targets
                    SET state = ?,
                        attempted_at = COALESCE(attempted_at, ?),
                        finished_at = CASE WHEN ? = 'succeeded' THEN ? ELSE finished_at END,
                        reported_url = COALESCE(?, reported_url),
                        error_message = ?
                  WHERE campaign_id = ? AND installation_id = ?
                    AND state <> 'succeeded'`,
                [
                  nextState, now, nextState, now,
                  (e.payload as any)?.url ?? null, errorMessage,
                  campaignId, e.installationId,
                ],
              );
            }
          }
        }

        // Airlock (GH-294, HUB-2): which hub policy revision this installation
        // applies, and a hub policy it refused. Like the fleet reports below, only
        // a key bound to the machine may speak for it: an org-wide key could
        // otherwise mark every installation up to date.
        if (keyInstallation && e.type === 'airlock.policy-applied') {
          await recordAirlockApplied(ctx.db, orgId, e.installationId, e.payload, e.occurredAt);
        } else if (keyInstallation && e.type === 'airlock.policy-refused') {
          await recordAirlockRefused(ctx.db, orgId, e.installationId, e.payload, e.occurredAt);
        }
        // A denial or an alert (HUB-1) is also kept for the admin's recent-denials
        // list, once the events are committed (below). Any key the event was
        // accepted from: it is a report like the event itself, not state
        // another installation's standing depends on.
        if (e.type === 'airlock.decision') airlockDecisions.push({ e, userKey });
        if (e.type === 'airlock.learning-proposal') airlockProposals.push(e);

        // Fleet upgrade events transition the matching directive_target.
        // Identified by directiveId in the payload + the event's installation_id.
        if (e.type === 'fleet:upgrade:started'
          || e.type === 'fleet:upgrade:succeeded'
          || e.type === 'fleet:upgrade:failed') {
          const directiveId = (e.payload as any)?.directiveId;
          // Mirror the repoint block above: a legacy org-wide key is bound to no
          // installation, so it cannot be attributed to the machine it claims to
          // speak for. One holder could otherwise post 'succeeded' for every
          // install in the org and an admin would read a broken rollout as
          // complete. (CGLAB-75.)
          if (!keyInstallation) {
            // fall through without transitioning anything
          } else if (typeof directiveId === 'string' && directiveId) {
            const nextState = e.type === 'fleet:upgrade:started' ? 'in_progress'
              : e.type === 'fleet:upgrade:succeeded' ? 'succeeded'
              : 'failed';
            const resultVersion = (e.payload as any)?.resultVersion ?? null;
            const errorMessage = (e.payload as any)?.error ?? null;
            // A late 'started' from a resurrected agent must not flip a
            // cancelled (or otherwise terminal) target back to in_progress —
            // that would re-wedge the installation the admin just force-
            // cancelled. Terminal succeeded/failed reports stay authoritative:
            // they are more truthful and cannot block future directives.
            // (Trade-off: an agent retrying after its own 'failed' report
            // won't show in_progress during the retry; its eventual terminal
            // report still lands.)
            const stateGuard = nextState === 'in_progress'
              ? `AND state IN ('pending', 'in_progress')`
              : '';
            // Terminal reports OVERWRITE error_message (null clears it):
            // otherwise a force-cancel's stamped message would survive a
            // genuine late failure reason, or linger on a succeeded row.
            const errorMessageSql = nextState === 'in_progress'
              ? 'COALESCE(?, error_message)'
              : '?';
            await ctx.db.run(
              `UPDATE upgrade_directive_targets
                 SET state = ?,
                     attempted_at = COALESCE(attempted_at, ?),
                     finished_at = CASE WHEN ? IN ('succeeded', 'failed') THEN ? ELSE finished_at END,
                     result_version = COALESCE(?, result_version),
                     error_message = ${errorMessageSql}
               WHERE directive_id = ? AND installation_id = ? ${stateGuard}
                 AND directive_id IN (SELECT id FROM upgrade_directives WHERE org_id = ?)`,
              [nextState, now, nextState, now, resultVersion, errorMessage, directiveId, e.installationId, orgId],
            );
            // Note: do NOT stamp installations.agenfk_version from
            // resultVersion here. resultVersion reflects on-disk after the
            // upgrade, but installations.agenfk_version is the actually-
            // running version (header from flusher's in-memory CURRENT_VERSION).
            // They diverge when the local process upgrades files but doesn't
            // restart — and that divergence is a signal worth surfacing in
            // the admin view, not papering over.
          }
        }
      }

      // Story 7: persist the running agenfk version once per batch when the
      // header carried one. Lifted out of the per-event loop because
      // INSERT OR IGNORE returns 0-changes for duplicates and the previous
      // per-iteration `continue` skipped this update — leaving
      // installations.agenfk_version stale across flusher restarts that
      // replay an already-ingested outbox. We only update when the header
      // is present so an absent header doesn't clobber a previously-known
      // version.
      if (agenfkVersion) {
        for (const installationId of seenInstallations) {
          await ctx.db.run(
            `UPDATE installations SET agenfk_version = ?, agenfk_version_updated_at = ?
             WHERE id = ? AND org_id = ?`,
            [agenfkVersion, now, installationId, orgId],
          );
        }
      }
    });

    if (rejected > 0) {
      // Rejections used to be invisible on both sides: the client treats any 200
      // as delivered and deletes the batch, so a systematic rejection destroys
      // events leaving no trace anywhere.
      console.warn(
        `[HUB] Rejected ${rejected} event(s) from org ${orgId}`
        + `${keyInstallation ? ` (installation ${keyInstallation})` : ' (org-wide key)'}.`,
      );
    }
    // The recent-denials list (HUB-1), after the transaction and outside it, one
    // row at a time: a row that cannot be written - whatever the reason - is
    // skipped and logged, and never fails or rolls back the events themselves.
    // A savepoint would keep it atomic with its event, but pg-mem, which the
    // suite runs Postgres on, cannot parse one.
    for (const { e, userKey } of airlockDecisions) {
      try {
        await recordAirlockDecision(ctx.db, orgId, e, userKey, e.payload);
      } catch (err) {
        // The id is the sender's: JSON-escaped and cut, and an argument, never the format string.
        console.warn('[AIRLOCK] stored event %s but could not list it as a denial: %s', JSON.stringify(String(e.eventId).slice(0, 200)), (err as Error).message);
      }
    }
    // Learning proposals (TEL-3) for Admin -> Airlock, the same way: after the
    // transaction, one event at a time, a failure skipped and logged.
    for (const e of airlockProposals) {
      try {
        await recordAirlockLearningProposal(ctx.db, orgId, e, e.payload);
      } catch (err) {
        console.warn('[AIRLOCK] stored event %s but could not list its proposed hosts: %s', JSON.stringify(String(e.eventId).slice(0, 200)), (err as Error).message);
      }
    }

    // The Airlock dataset (DS-2), after the transaction too, but a failure is not
    // swallowed: those rows exist nowhere else, so the batch is answered 503 (below,
    // once every other side effect has run) and the installation sends it again.
    // Events already stored are ignored on the resend; dataset rows are too.
    let datasetFailed = false;
    try {
      await recordAirlockDataset(ctx.db, orgId, airlockDataset);
    } catch (err) {
      datasetFailed = true;
      console.warn('[AIRLOCK] could not keep %d dataset row(s), asking for the batch again: %s', airlockDataset.length, (err as Error).message);
    }

    // Roll up the past days this batch stored (#223). The timer only rolls up
    // from the latest rolled-up day forward, so an event dated before it — an
    // outbox catching up after days offline, or a deadletter requeue resending
    // refused events with their original occurredAt — would count in totals and
    // the PR overview but never in the per-day series. After the transaction:
    // the events are stored either way, and a failure here only warns.
    try {
      await recomputeBackdatedDays(ctx.db, orgId, ingestedDays);
    } catch (err) {
      console.warn('[ROLLUP] stored backdated events but could not roll up their days:', (err as Error).message);
    }

    // Federation (CGLAB-184). Deliberately AFTER the ingest transaction and
    // outside it: queueing for the parent is a side effect of having stored an
    // event, never a condition of storing it.
    //
    // forwardEvents is total by construction — it catches per event and
    // reports failure as a value — so this catch is unreachable today and no
    // test can reach it either. It stays because the property it protects is
    // the load-bearing one: if someone later makes that function throw, a
    // developer's `agenfk` should still not start failing because of a parent
    // hub they have never heard of.
    try {
      await forwardEvents(ctx.db, ctx.config.secretKey, forwardable);
    } catch (err) {
      console.warn('[FEDERATION] could not queue events for the parent:', (err as Error).message);
    }

    // Self-heal an unbound key (BUG bb27c0aa): a binding is written once, at
    // issuance, and never repaired, so a key minted without one — the admin
    // "create key" form, an older CLI — would stay invisible to every fleet
    // command forever. Production had two members in exactly that state: their
    // events ingested fine, but no upgrade directive could ever reach them.
    if (!keyInstallation) {
      await selfBindUnboundKey(ctx, orgId, req.hubApiKey!.tokenHash, seenInstallations);
    }

    if (datasetFailed) {
      res.status(503).json({ error: 'The hub could not keep this batch\'s Airlock dataset rows; send it again.' });
      return;
    }
    res.json({ ingested, skipped, rejected, hiddenDropped, installationId: installationFromHeader, rejections });
  }));

  return router;
}
