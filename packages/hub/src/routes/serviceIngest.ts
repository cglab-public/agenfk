import { Router, Request, Response } from 'express';
import { priceTokens, type PricesData } from '@agenfk/core';
import { HubServerContext } from '../server.js';
import { requireServiceToken } from '../auth/serviceToken.js';
import { recomputeBackdatedDays, utcDayOf } from '../rollup.js';
import { canonicalOccurredAt } from '../util/occurredAt.js';
import { sanitizeRemoteUrl, remoteUrlFromRepo } from '../util/remoteUrl.js';
import { loadAliasMap, resolveAliasKey } from '../util/userKeyAlias.js';
import { isEmailShapedKey } from '../util/userKey.js';
import { loadModelMappings, resolveModelId, type ModelMapping } from '../util/modelMapping.js';
import { rateLimit, clientIp } from '../util/rateLimit.js';
import { asyncRoute } from '../util/asyncRoute.js';
import {
  ACTOR_KINDS,
  DEFAULT_SERVICE_ACTOR_KIND,
  parseActorKind,
  type ActorKind,
} from '../util/actorKind.js';
import { ReceiptError, storeReceipt } from '../services/receipts.js';
import { reportCapOf } from './receipts.js';
import { zeroTotals, type ModelRow, type UsageTotalsRow } from '../util/usageGroup.js';

/** Hard ceiling on total items processed in a single autonomous ingestion batch. */
export const MAX_AUTONOMOUS_ITEMS_PER_BATCH = 500;

/** Event type written for standalone autonomous token usage events. */
export const TOKEN_EVENT_TYPE = 'usage.token-event';

/**
 * Built-in fallback price table (USD per million tokens) used when the Hub is
 * not configured with an explicit `config.priceTable`. Keeps ingestion
 * deterministic and offline-safe while normalizing common frontier models.
 */
export const DEFAULT_HUB_PRICE_TABLE: PricesData = {
  prices: [
    { id: 'claude-opus-4.5', input: 5, output: 25, input_cached: 0.5 },
    { id: 'claude-opus-4', input: 15, output: 75, input_cached: 1.5 },
    { id: 'claude-sonnet-4.5', input: 3, output: 15, input_cached: 0.3 },
    { id: 'claude-sonnet-4', input: 3, output: 15, input_cached: 0.3 },
    { id: 'claude-3.5-sonnet', input: 3, output: 15, input_cached: 0.3 },
    { id: 'claude-3-5-haiku', input: 0.8, output: 4, input_cached: 0.08 },
    { id: 'gpt-4o', input: 2.5, output: 10, input_cached: 1.25 },
    { id: 'gpt-4o-mini', input: 0.15, output: 0.6, input_cached: 0.075 },
    { id: 'o3-mini', input: 1.1, output: 4.4, input_cached: 0.55 },
    { id: 'gemini-2.5-pro', input: 1.25, output: 10, input_cached: 0.3125 },
    { id: 'gemini-2.5-flash', input: 0.15, output: 0.6, input_cached: 0.0375 },
    { id: 'deepseek-chat', input: 0.27, output: 1.1, input_cached: 0.07 },
    { id: 'deepseek-reasoner', input: 0.55, output: 2.19, input_cached: 0.14 },
  ],
};

export interface AutonomousIngestRejection {
  kind: 'agentRuns' | 'tokenEvents' | 'prs' | 'ciReceipts';
  index: number;
  id: string | null;
  reason: string;
  message?: string;
}

interface BucketCounts {
  ingested: number;
  skipped: number;
  rejected: number;
}

const zeroCounts = (): BucketCounts => ({ ingested: 0, skipped: 0, rejected: 0 });

const nonEmptyStr = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const nonNegNum = (v: unknown, fallback = 0): number => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const nonNegInt = (v: unknown, fallback = 0): number => Math.trunc(nonNegNum(v, fallback));

function resolvePriceTable(cfg: HubServerContext['config']['priceTable']): PricesData {
  if (!cfg) return DEFAULT_HUB_PRICE_TABLE;
  const resolved = typeof cfg === 'function' ? cfg() : cfg;
  return resolved && Array.isArray(resolved.prices) ? resolved : DEFAULT_HUB_PRICE_TABLE;
}

function resolveRemoteUrl(item: Record<string, unknown>, batchRepo: string | null): string | null {
  const raw = nonEmptyStr(item.remoteUrl) ?? nonEmptyStr(item.repo) ?? batchRepo;
  if (!raw) return null;
  if (/^[^/\s]+\/[^/\s]+$/.test(raw)) {
    const derived = remoteUrlFromRepo(raw);
    return derived ? sanitizeRemoteUrl(derived) : sanitizeRemoteUrl(raw);
  }
  return sanitizeRemoteUrl(raw);
}

function resolveIdempotencyKey(item: Record<string, unknown>): string | null {
  const key = nonEmptyStr(item.idempotencyKey) ?? nonEmptyStr(item.eventId) ?? nonEmptyStr(item.id);
  if (!key || key.length > 200) return null;
  return key;
}

function resolveItemActorKind(
  item: Record<string, unknown>,
  batchDefault: ActorKind,
): { ok: true; actorKind: ActorKind } | { ok: false } {
  const raw = item.actorKind ?? item.actor_kind;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, actorKind: batchDefault };
  }
  const parsed = parseActorKind(raw);
  return parsed ? { ok: true, actorKind: parsed } : { ok: false };
}

function resolveUserKey(
  item: Record<string, unknown>,
  batch: { requesterEmail: string | null; requesterId: string | null; workerId: string | null; tokenLabel: string | null },
  actorKind: ActorKind,
  aliasMap: Map<string, string>,
): { userKey: string; requesterEmail: string | null; requesterId: string | null } {
  const requesterEmail = nonEmptyStr(item.requesterEmail) ?? batch.requesterEmail;
  const requesterId = nonEmptyStr(item.requesterId) ?? batch.requesterId;
  if (requesterEmail) {
    const normalized = requesterEmail.toLowerCase();
    return { userKey: resolveAliasKey(normalized, aliasMap), requesterEmail: normalized, requesterId };
  }
  if (requesterId) {
    const lower = requesterId.toLowerCase();
    if (isEmailShapedKey(lower)) {
      return { userKey: resolveAliasKey(lower, aliasMap), requesterEmail: lower, requesterId };
    }
    return { userKey: resolveAliasKey(`requester:${requesterId}`, aliasMap), requesterEmail: null, requesterId };
  }
  const worker = nonEmptyStr(item.workerId) ?? batch.workerId ?? batch.tokenLabel ?? 'service';
  return { userKey: `${actorKind}:${worker}`, requesterEmail: null, requesterId: null };
}

function resolveSyntheticInstallationId(
  item: Record<string, unknown>,
  batchWorkerId: string | null,
  tokenLabel: string | null,
  tokenHash: string,
): string {
  const worker = nonEmptyStr(item.workerId) ?? batchWorkerId ?? tokenLabel ?? tokenHash.slice(0, 12);
  return `service:${worker}`;
}

function normalizeModelUsageRow(
  raw: Record<string, unknown>,
  mapping: ModelMapping,
  pricesData: PricesData,
  defaultClient = 'autonomous',
): ModelRow & { rawModel: string } {
  const rawModel = nonEmptyStr(raw.model) ?? 'unknown';
  const canonicalModel = resolveModelId(rawModel, mapping) ?? rawModel;
  const client = nonEmptyStr(raw.client) ?? nonEmptyStr(raw.harness) ?? defaultClient;
  const turns = Math.max(1, nonNegInt(raw.turns, 1));
  const input = nonNegInt(raw.input ?? raw.inputTokens, 0);
  const output = nonNegInt(raw.output ?? raw.outputTokens, 0);
  const cacheRead = nonNegInt(raw.cacheRead ?? raw.cacheReadTokens, 0);
  const cacheWrite = nonNegInt(raw.cacheWrite ?? raw.cacheWriteTokens, 0);
  const reasoning = nonNegInt(raw.reasoning ?? raw.reasoningTokens, 0);
  const costUsd = nonNegNum(raw.costUsd, 0);
  let estimatedCostUsd = nonNegNum(raw.estimatedCostUsd, 0);
  let unpricedTurns = nonNegInt(raw.unpricedTurns, 0);

  if (costUsd > 0) {
    unpricedTurns = 0;
  } else if (estimatedCostUsd > 0) {
    unpricedTurns = 0;
  } else {
    const tokens = { input, output, cacheRead, cacheWrite };
    const priced =
      priceTokens(canonicalModel, tokens, pricesData)
      ?? (canonicalModel !== rawModel ? priceTokens(rawModel, tokens, pricesData) : null);
    if (priced !== null) {
      estimatedCostUsd = priced;
      unpricedTurns = 0;
    } else {
      estimatedCostUsd = 0;
      unpricedTurns = raw.unpricedTurns !== undefined ? unpricedTurns : turns;
    }
  }

  return {
    client,
    model: canonicalModel,
    rawModel,
    turns,
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    costUsd,
    estimatedCostUsd,
    unpricedTurns,
  };
}

function sumModelRows(rows: ModelRow[]): UsageTotalsRow {
  const total = zeroTotals();
  for (const r of rows) {
    total.turns += r.turns;
    total.input += r.input;
    total.cacheRead += r.cacheRead;
    total.cacheWrite += r.cacheWrite;
    total.output += r.output;
    total.reasoning += r.reasoning;
    total.costUsd += r.costUsd;
    total.estimatedCostUsd += r.estimatedCostUsd;
    total.unpricedTurns += r.unpricedTurns;
  }
  return total;
}

function normalizeEmbeddedUsage(
  usage: unknown,
  mapping: ModelMapping,
  pricesData: PricesData,
  defaultClient = 'autonomous',
): Record<string, unknown> | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const u = usage as Record<string, unknown>;
  const normalizeBlock = (block: Record<string, unknown>) => {
    const byModelRaw = Array.isArray(block.byModel) ? block.byModel : [];
    const byModel = byModelRaw
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && !Array.isArray(m))
      .map((m) => normalizeModelUsageRow(m, mapping, pricesData, defaultClient));
    if (byModel.length > 0) {
      return {
        ...block,
        byModel,
        total: sumModelRows(byModel),
      };
    }
    return block;
  };
  const out = normalizeBlock(u);
  if (u.own && typeof u.own === 'object' && !Array.isArray(u.own)) {
    out.own = normalizeBlock(u.own as Record<string, unknown>);
  }
  return out;
}

const INSERT_AUTONOMOUS_EVENT_SQL = `
  INSERT OR IGNORE INTO events
  (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, project_id, item_id, item_type, remote_url, item_title, external_id, reporting_version, payload, actor_kind)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/**
 * Service-token-authenticated ingestion endpoint for autonomous/headless workers (GH-433).
 *
 *   POST /v1/ingest/autonomous
 *
 * Authenticated via `requireServiceToken(ctx, 'events:ingest')`.
 * Accepts batched `agentRuns` (`agent-runs`), `tokenEvents` (`token-events`),
 * `prs` (with leaf-only sizing), and `ciReceipts` (`ci/receipts`).
 *
 * Never creates persistent `installations` rows; idempotent on per-item
 * `idempotencyKey` / `eventId` / `id`; applies org `modelMapping` and
 * `priceTable` normalization to ingested token usage.
 */
export function serviceIngestRouter(ctx: HubServerContext): Router {
  const router = Router();
  const requireToken = requireServiceToken(ctx, 'events:ingest');
  const perAddress = rateLimit({
    windowMs: 60 * 1000,
    max: 600,
    message: 'Too many autonomous ingestion requests, slow down.',
  });
  const perToken = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    keyFn: (req) => req.hubServiceToken?.tokenHash ?? clientIp(req),
    message: 'Too many autonomous ingestion requests, slow down.',
  });

  router.post(
    '/ingest/autonomous',
    perAddress,
    requireToken,
    perToken,
    asyncRoute(async (req: Request, res: Response) => {
      const tokenCtx = req.hubServiceToken!;
      const orgId = tokenCtx.orgId;
      const body = req.body;

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }

      const bodyOrgId = nonEmptyStr(body.orgId);
      if (bodyOrgId && bodyOrgId !== orgId) {
        res.status(403).json({ error: 'Body orgId does not match service token orgId.', code: 'org_mismatch' });
        return;
      }

      const batchSource = nonEmptyStr(body.source);
      const rawBatchActorKind = body.actorKind ?? body.actor_kind;
      let batchActorKind: ActorKind;
      if (rawBatchActorKind !== undefined && rawBatchActorKind !== null && rawBatchActorKind !== '') {
        const parsed = parseActorKind(rawBatchActorKind);
        if (!parsed) {
          res.status(400).json({
            error: `Invalid actorKind "${String(rawBatchActorKind)}". Allowed: ${ACTOR_KINDS.join(', ')}.`,
          });
          return;
        }
        batchActorKind = parsed;
      } else if (batchSource === 'factory') {
        batchActorKind = 'factory';
      } else {
        batchActorKind = DEFAULT_SERVICE_ACTOR_KIND;
      }

      const rawAgentRuns = body.agentRuns ?? body['agent-runs'];
      const rawTokenEvents = body.tokenEvents ?? body['token-events'];
      const rawPrs = body.prs;
      const rawCiReceipts = body.ciReceipts ?? body['ci/receipts'];

      if (rawAgentRuns !== undefined && !Array.isArray(rawAgentRuns)) {
        res.status(400).json({ error: 'agentRuns must be an array.' });
        return;
      }
      if (rawTokenEvents !== undefined && !Array.isArray(rawTokenEvents)) {
        res.status(400).json({ error: 'tokenEvents must be an array.' });
        return;
      }
      if (rawPrs !== undefined && !Array.isArray(rawPrs)) {
        res.status(400).json({ error: 'prs must be an array.' });
        return;
      }
      if (rawCiReceipts !== undefined && !Array.isArray(rawCiReceipts)) {
        res.status(400).json({ error: 'ciReceipts must be an array.' });
        return;
      }

      const agentRuns: unknown[] = rawAgentRuns ?? [];
      const tokenEvents: unknown[] = rawTokenEvents ?? [];
      const prs: unknown[] = rawPrs ?? [];
      const ciReceipts: unknown[] = rawCiReceipts ?? [];

      const totalItems = agentRuns.length + tokenEvents.length + prs.length + ciReceipts.length;
      if (totalItems === 0) {
        res.status(400).json({
          error: 'Body must contain at least one item in agentRuns, tokenEvents, prs, or ciReceipts.',
        });
        return;
      }
      if (totalItems > MAX_AUTONOMOUS_ITEMS_PER_BATCH) {
        res.status(413).json({
          error: `Too many items in one batch (max ${MAX_AUTONOMOUS_ITEMS_PER_BATCH}).`,
        });
        return;
      }

      const batchDefaults = {
        requesterEmail: nonEmptyStr(body.requesterEmail),
        requesterId: nonEmptyStr(body.requesterId),
        workerId: nonEmptyStr(body.workerId),
        projectId: nonEmptyStr(body.projectId),
        repo: nonEmptyStr(body.remoteUrl) ?? nonEmptyStr(body.repo),
        tokenLabel: tokenCtx.label,
      };

      const [hiddenRows, aliasMap, modelMapping] = await Promise.all([
        ctx.db.all<{ user_key: string }>('SELECT user_key FROM hidden_users WHERE org_id = ?', [orgId]),
        loadAliasMap(ctx.db, orgId),
        loadModelMappings(ctx.db, orgId),
      ]);
      const hiddenUserKeys = new Set(hiddenRows.map((r) => r.user_key));
      const pricesData = resolvePriceTable(ctx.config.priceTable);

      const now = new Date().toISOString();
      const counts = {
        agentRuns: zeroCounts(),
        tokenEvents: zeroCounts(),
        prs: zeroCounts(),
        ciReceipts: zeroCounts(),
      };
      const rejections: AutonomousIngestRejection[] = [];
      const ingestedDays = new Set<string>();

      // 1. Store event-backed items (agentRuns, tokenEvents, prs) atomically in one transaction.
      await ctx.db.transaction(async () => {
        // 1a. agentRuns
        for (let i = 0; i < agentRuns.length; i++) {
          const raw = agentRuns[i];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            counts.agentRuns.rejected++;
            rejections.push({ kind: 'agentRuns', index: i, id: null, reason: 'invalid', message: 'Item must be an object.' });
            continue;
          }
          const item = raw as Record<string, unknown>;
          const eventId = resolveIdempotencyKey(item);
          const occurredAt = canonicalOccurredAt(item.occurredAt);
          if (!eventId || !occurredAt) {
            counts.agentRuns.rejected++;
            rejections.push({
              kind: 'agentRuns',
              index: i,
              id: eventId,
              reason: 'invalid',
              message: 'Requires non-empty id/idempotencyKey and valid ISO occurredAt.',
            });
            continue;
          }
          const itemOrg = nonEmptyStr(item.orgId);
          if (itemOrg && itemOrg !== orgId) {
            counts.agentRuns.rejected++;
            rejections.push({ kind: 'agentRuns', index: i, id: eventId, reason: 'org_mismatch' });
            continue;
          }
          const ak = resolveItemActorKind(item, batchActorKind);
          if (!ak.ok) {
            counts.agentRuns.rejected++;
            rejections.push({ kind: 'agentRuns', index: i, id: eventId, reason: 'invalid_actor_kind' });
            continue;
          }
          const { userKey, requesterEmail, requesterId } = resolveUserKey(item, batchDefaults, ak.actorKind, aliasMap);
          if (hiddenUserKeys.has(userKey)) {
            counts.agentRuns.rejected++;
            rejections.push({ kind: 'agentRuns', index: i, id: eventId, reason: 'hidden_user' });
            continue;
          }

          const installationId = resolveSyntheticInstallationId(item, batchDefaults.workerId, tokenCtx.label, tokenCtx.tokenHash);
          const eventType = nonEmptyStr(item.type) ?? 'agent.run';
          const remoteUrl = resolveRemoteUrl(item, batchDefaults.repo);
          const projectId = nonEmptyStr(item.projectId) ?? batchDefaults.projectId;
          const itemId = nonEmptyStr(item.itemId);
          const itemType = nonEmptyStr(item.itemType);
          const itemTitle = nonEmptyStr(item.itemTitle);
          const externalId = nonEmptyStr(item.externalId);
          const harness = nonEmptyStr(item.harness) ?? nonEmptyStr(item.client);
          const rawModel = nonEmptyStr(item.model);
          const canonicalModel = rawModel ? (resolveModelId(rawModel, modelMapping) ?? rawModel) : null;
          const normalizedUsage = normalizeEmbeddedUsage(item.usage, modelMapping, pricesData, harness ?? 'autonomous');

          const extraPayload =
            item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
              ? (item.payload as Record<string, unknown>)
              : {};
          const innerPayload: Record<string, unknown> = {
            ...extraPayload,
            ...(item.status !== undefined ? { status: item.status } : {}),
            ...(item.fromStatus !== undefined ? { fromStatus: item.fromStatus } : {}),
            ...(item.toStatus !== undefined ? { toStatus: item.toStatus } : {}),
            ...(item.flowRevision !== undefined ? { flowRevision: item.flowRevision } : {}),
            ...(item.compliant !== undefined ? { compliant: item.compliant } : {}),
            ...(harness ? { harness } : {}),
            ...(canonicalModel ? { model: canonicalModel, rawModel } : {}),
            ...(item.durationMs !== undefined ? { durationMs: nonNegNum(item.durationMs, 0) } : {}),
            ...(normalizedUsage ? { usage: normalizedUsage } : {}),
            ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
            ...(batchSource ? { source: batchSource } : {}),
            ...(requesterEmail ? { requesterEmail } : {}),
            ...(requesterId ? { requesterId } : {}),
          };

          const envelope = {
            eventId,
            orgId,
            installationId,
            occurredAt,
            type: eventType,
            actorKind: ak.actorKind,
            ...(projectId ? { projectId } : {}),
            ...(itemId ? { itemId } : {}),
            ...(itemType ? { itemType } : {}),
            ...(remoteUrl ? { remoteUrl } : {}),
            ...(itemTitle ? { itemTitle } : {}),
            ...(externalId ? { externalId } : {}),
            actor: {
              osUser: userKey,
              ...(requesterEmail ? { gitEmail: requesterEmail } : {}),
            },
            payload: innerPayload,
          };

          const r = await ctx.db.run(INSERT_AUTONOMOUS_EVENT_SQL, [
            eventId, orgId, installationId, userKey, occurredAt, now,
            eventType, projectId, itemId, itemType, remoteUrl, itemTitle, externalId,
            null, JSON.stringify(envelope), ak.actorKind,
          ]);
          if (r.changes === 0) {
            counts.agentRuns.skipped++;
          } else {
            counts.agentRuns.ingested++;
            ingestedDays.add(utcDayOf(occurredAt));
          }
        }

        // 1b. tokenEvents
        for (let i = 0; i < tokenEvents.length; i++) {
          const raw = tokenEvents[i];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            counts.tokenEvents.rejected++;
            rejections.push({ kind: 'tokenEvents', index: i, id: null, reason: 'invalid', message: 'Item must be an object.' });
            continue;
          }
          const item = raw as Record<string, unknown>;
          const eventId = resolveIdempotencyKey(item);
          const occurredAt = canonicalOccurredAt(item.occurredAt);
          const rawModel = nonEmptyStr(item.model);
          if (!eventId || !occurredAt || !rawModel) {
            counts.tokenEvents.rejected++;
            rejections.push({
              kind: 'tokenEvents',
              index: i,
              id: eventId,
              reason: 'invalid',
              message: 'Requires non-empty id/idempotencyKey, valid ISO occurredAt, and model.',
            });
            continue;
          }
          const itemOrg = nonEmptyStr(item.orgId);
          if (itemOrg && itemOrg !== orgId) {
            counts.tokenEvents.rejected++;
            rejections.push({ kind: 'tokenEvents', index: i, id: eventId, reason: 'org_mismatch' });
            continue;
          }
          const ak = resolveItemActorKind(item, batchActorKind);
          if (!ak.ok) {
            counts.tokenEvents.rejected++;
            rejections.push({ kind: 'tokenEvents', index: i, id: eventId, reason: 'invalid_actor_kind' });
            continue;
          }
          const { userKey, requesterEmail, requesterId } = resolveUserKey(item, batchDefaults, ak.actorKind, aliasMap);
          if (hiddenUserKeys.has(userKey)) {
            counts.tokenEvents.rejected++;
            rejections.push({ kind: 'tokenEvents', index: i, id: eventId, reason: 'hidden_user' });
            continue;
          }

          const installationId = resolveSyntheticInstallationId(item, batchDefaults.workerId, tokenCtx.label, tokenCtx.tokenHash);
          const remoteUrl = resolveRemoteUrl(item, batchDefaults.repo);
          const projectId = nonEmptyStr(item.projectId) ?? batchDefaults.projectId;
          const itemId = nonEmptyStr(item.itemId);
          const itemType = nonEmptyStr(item.itemType);
          const itemTitle = nonEmptyStr(item.itemTitle);
          const externalId = nonEmptyStr(item.externalId);

          const normalizedRow = normalizeModelUsageRow(item, modelMapping, pricesData);
          const total = sumModelRows([normalizedRow]);

          const envelope = {
            eventId,
            orgId,
            installationId,
            occurredAt,
            type: TOKEN_EVENT_TYPE,
            actorKind: ak.actorKind,
            ...(projectId ? { projectId } : {}),
            ...(itemId ? { itemId } : {}),
            ...(itemType ? { itemType } : {}),
            ...(remoteUrl ? { remoteUrl } : {}),
            ...(itemTitle ? { itemTitle } : {}),
            ...(externalId ? { externalId } : {}),
            actor: {
              osUser: userKey,
              ...(requesterEmail ? { gitEmail: requesterEmail } : {}),
            },
            payload: {
              client: normalizedRow.client,
              model: normalizedRow.model,
              rawModel: normalizedRow.rawModel,
              usage: {
                total,
                byModel: [normalizedRow],
              },
              ...(batchSource ? { source: batchSource } : {}),
              ...(requesterEmail ? { requesterEmail } : {}),
              ...(requesterId ? { requesterId } : {}),
              ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
            },
          };

          const r = await ctx.db.run(INSERT_AUTONOMOUS_EVENT_SQL, [
            eventId, orgId, installationId, userKey, occurredAt, now,
            TOKEN_EVENT_TYPE, projectId, itemId, itemType, remoteUrl, itemTitle, externalId,
            null, JSON.stringify(envelope), ak.actorKind,
          ]);
          if (r.changes === 0) {
            counts.tokenEvents.skipped++;
          } else {
            counts.tokenEvents.ingested++;
            ingestedDays.add(utcDayOf(occurredAt));
          }
        }

        // 1c. prs
        for (let i = 0; i < prs.length; i++) {
          const raw = prs[i];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            counts.prs.rejected++;
            rejections.push({ kind: 'prs', index: i, id: null, reason: 'invalid', message: 'Item must be an object.' });
            continue;
          }
          const item = raw as Record<string, unknown>;
          const eventId = resolveIdempotencyKey(item);
          const occurredAt = canonicalOccurredAt(item.occurredAt);
          const repo = nonEmptyStr(item.repo) ?? batchDefaults.repo;
          const prNumber = typeof item.prNumber === 'number' ? item.prNumber : Number(item.prNumber);
          if (!eventId || !occurredAt || !repo || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
            counts.prs.rejected++;
            rejections.push({
              kind: 'prs',
              index: i,
              id: eventId,
              reason: 'invalid',
              message: 'Requires non-empty id/idempotencyKey, valid ISO occurredAt, repo, and positive integer prNumber.',
            });
            continue;
          }
          const itemOrg = nonEmptyStr(item.orgId);
          if (itemOrg && itemOrg !== orgId) {
            counts.prs.rejected++;
            rejections.push({ kind: 'prs', index: i, id: eventId, reason: 'org_mismatch' });
            continue;
          }
          const ak = resolveItemActorKind(item, batchActorKind);
          if (!ak.ok) {
            counts.prs.rejected++;
            rejections.push({ kind: 'prs', index: i, id: eventId, reason: 'invalid_actor_kind' });
            continue;
          }
          const { userKey, requesterEmail, requesterId } = resolveUserKey(item, batchDefaults, ak.actorKind, aliasMap);
          if (hiddenUserKeys.has(userKey)) {
            counts.prs.rejected++;
            rejections.push({ kind: 'prs', index: i, id: eventId, reason: 'hidden_user' });
            continue;
          }

          const installationId = resolveSyntheticInstallationId(item, batchDefaults.workerId, tokenCtx.label, tokenCtx.tokenHash);
          const eventType =
            item.type === 'pr.updated' || item.action === 'updated'
              ? 'pr.updated'
              : 'pr.opened';
          const remoteUrl = resolveRemoteUrl({ ...item, repo }, batchDefaults.repo);
          const projectId = nonEmptyStr(item.projectId) ?? batchDefaults.projectId;
          const itemId = nonEmptyStr(item.itemId);
          const itemType = nonEmptyStr(item.itemType);
          const itemTitle = nonEmptyStr(item.itemTitle);
          const externalId = nonEmptyStr(item.externalId);

          const rawModel = nonEmptyStr(item.model);
          const canonicalModel = rawModel ? (resolveModelId(rawModel, modelMapping) ?? rawModel) : null;
          const harness = nonEmptyStr(item.harness) ?? nonEmptyStr(item.client);

          const sizingObj =
            item.sizing && typeof item.sizing === 'object' && !Array.isArray(item.sizing)
              ? (item.sizing as Record<string, unknown>)
              : {};
          const shadowObj =
            item.sizingShadow && typeof item.sizingShadow === 'object' && !Array.isArray(item.sizingShadow)
              ? (item.sizingShadow as Record<string, unknown>)
              : {};
          const leafStory = nonNegInt(item.leafStory ?? sizingObj.leafStory, 0);
          const task = nonNegInt(shadowObj.task ?? sizingObj.task, 0);
          const bug = nonNegInt(shadowObj.bug ?? sizingObj.bug, 0);

          const envelope = {
            eventId,
            orgId,
            installationId,
            occurredAt,
            type: eventType,
            actorKind: ak.actorKind,
            ...(projectId ? { projectId } : {}),
            ...(itemId ? { itemId } : {}),
            ...(itemType ? { itemType } : {}),
            ...(remoteUrl ? { remoteUrl } : {}),
            ...(itemTitle ? { itemTitle } : {}),
            ...(externalId ? { externalId } : {}),
            actor: {
              osUser: userKey,
              ...(requesterEmail ? { gitEmail: requesterEmail } : {}),
            },
            payload: {
              repo,
              prNumber,
              leafStory,
              sizingShadow: { task, bug },
              ...(canonicalModel ? { model: canonicalModel, rawModel } : {}),
              ...(harness ? { harness } : {}),
              ...(batchSource ? { source: batchSource } : {}),
              ...(requesterEmail ? { requesterEmail } : {}),
              ...(requesterId ? { requesterId } : {}),
              ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
            },
          };

          const r = await ctx.db.run(INSERT_AUTONOMOUS_EVENT_SQL, [
            eventId, orgId, installationId, userKey, occurredAt, now,
            eventType, projectId, itemId, itemType, remoteUrl, itemTitle, externalId,
            null, JSON.stringify(envelope), ak.actorKind,
          ]);
          if (r.changes === 0) {
            counts.prs.skipped++;
          } else {
            counts.prs.ingested++;
            ingestedDays.add(utcDayOf(occurredAt));
          }
        }
      });

      // 2. Store CI receipts via the canonical write-once receipts service (each manages its own transaction).
      const reportCap = reportCapOf(ctx);
      for (let i = 0; i < ciReceipts.length; i++) {
        const raw = ciReceipts[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          counts.ciReceipts.rejected++;
          rejections.push({ kind: 'ciReceipts', index: i, id: null, reason: 'invalid_receipt', message: 'Item must be an object.' });
          continue;
        }
        const item = raw as Record<string, unknown>;
        const ak = resolveItemActorKind(item, batchActorKind);
        if (!ak.ok) {
          counts.ciReceipts.rejected++;
          rejections.push({ kind: 'ciReceipts', index: i, id: nonEmptyStr(item.id), reason: 'invalid_actor_kind' });
          continue;
        }
        const itemOrg = nonEmptyStr(item.orgId);
        if (itemOrg && itemOrg !== orgId) {
          counts.ciReceipts.rejected++;
          rejections.push({ kind: 'ciReceipts', index: i, id: nonEmptyStr(item.id), reason: 'org_mismatch' });
          continue;
        }

        // Accept either `{ receipt: {...}, report?: ... }` or flat `{ id, repo, kind, version, ... }`.
        const hasEnvelope = item.receipt && typeof item.receipt === 'object' && !Array.isArray(item.receipt);
        const receiptObj: Record<string, unknown> = hasEnvelope
          ? { ...(item.receipt as Record<string, unknown>) }
          : { ...item };
        if (!hasEnvelope) {
          delete receiptObj.report;
          delete receiptObj.actorKind;
          delete receiptObj.actor_kind;
          delete receiptObj.workerId;
          delete receiptObj.orgId;
        }
        if (!nonEmptyStr(receiptObj.repo) && batchDefaults.repo) {
          receiptObj.repo = batchDefaults.repo;
        }
        const receiptBody = {
          receipt: receiptObj,
          ...(item.report !== undefined ? { report: item.report } : {}),
        };
        const installationId = resolveSyntheticInstallationId(item, batchDefaults.workerId, tokenCtx.label, tokenCtx.tokenHash);
        const receiptId = nonEmptyStr(receiptObj.id);

        try {
          const stored = await storeReceipt(ctx.db, orgId, installationId, receiptBody, reportCap, {
            actorKind: ak.actorKind,
            allowUnclaimedRepo: true,
          });
          if (stored.stored === 'new') {
            counts.ciReceipts.ingested++;
          } else {
            counts.ciReceipts.skipped++;
          }
        } catch (err) {
          if (err instanceof ReceiptError) {
            counts.ciReceipts.rejected++;
            rejections.push({
              kind: 'ciReceipts',
              index: i,
              id: receiptId,
              reason: err.code,
              message: err.message,
            });
          } else {
            throw err;
          }
        }
      }

      try {
        await recomputeBackdatedDays(ctx.db, orgId, ingestedDays);
      } catch (err) {
        console.warn('[ROLLUP] stored backdated autonomous events but could not roll up their days:', (err as Error).message);
      }

      const ingested =
        counts.agentRuns.ingested + counts.tokenEvents.ingested + counts.prs.ingested + counts.ciReceipts.ingested;
      const skipped =
        counts.agentRuns.skipped + counts.tokenEvents.skipped + counts.prs.skipped + counts.ciReceipts.skipped;
      const rejected =
        counts.agentRuns.rejected + counts.tokenEvents.rejected + counts.prs.rejected + counts.ciReceipts.rejected;

      res.status(200).json({
        ok: true,
        orgId,
        ingested,
        skipped,
        rejected,
        counts,
        rejections,
      });
    }),
  );

  return router;
}
