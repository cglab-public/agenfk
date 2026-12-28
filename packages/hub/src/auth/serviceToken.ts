import { randomBytes, timingSafeEqual } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { DB } from '../db.js';
import { hashToken } from './apiKey.js';
import type { HubServerConfig } from '../types.js';

/** Prefix every DB-issued service token carries so it is visually distinct from `agk_` and `ci_`. */
export const SERVICE_TOKEN_PREFIX = 'svc_';

/**
 * Explicit scopes a service token may carry.
 * - `readonly:sync`: read-only org Airlock policy & Flow snapshot (`GET /v1/readonly/sync`, GH-432).
 * - `events:ingest`: headless/worker event ingestion (reused by GH-433).
 */
export const SERVICE_TOKEN_SCOPES = ['readonly:sync', 'events:ingest'] as const;
export type ServiceTokenScope = (typeof SERVICE_TOKEN_SCOPES)[number];

/** A token's last use is written at most this often. */
const LAST_USED_EVERY_MS = 60_000;

export interface ServiceTokenConfig {
  token: string;
  /** Defaults to HubServerConfig.defaultOrgId when omitted. */
  orgId?: string;
  /** Defaults to ['readonly:sync'] when omitted. */
  scopes?: readonly ServiceTokenScope[];
  label?: string | null;
}

export interface ServiceTokenContext {
  orgId: string;
  tokenHash: string;
  scopes: readonly ServiceTokenScope[];
  source: 'db' | 'env';
  label: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    hubServiceToken?: ServiceTokenContext;
  }
}

export function isServiceTokenScope(value: unknown): value is ServiceTokenScope {
  return typeof value === 'string' && (SERVICE_TOKEN_SCOPES as readonly string[]).includes(value);
}

export function generateServiceToken(): string {
  // 32 bytes = 256 bits of entropy, matching api_keys and ci_tokens.
  return SERVICE_TOKEN_PREFIX + randomBytes(32).toString('hex');
}

/**
 * Parse `AGENFK_HUB_SERVICE_TOKENS` from environment into static service token entries.
 *
 * Supported formats:
 *  1. JSON array: `[{"token":"svc_...","orgId":"acme","scopes":["readonly:sync"],"label":"ci"}]`
 *  2. Comma-separated entries: `svc_tok1=readonly:sync,svc_tok2=readonly:sync+events:ingest`
 *     (when `=scopes` is omitted, defaults to `['readonly:sync']`).
 */
export function parseServiceTokensEnv(raw: string | undefined, defaultOrgId: string): ServiceTokenConfig[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      throw new Error(`AGENFK_HUB_SERVICE_TOKENS is not valid JSON: ${(e as Error).message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('AGENFK_HUB_SERVICE_TOKENS JSON must be an array.');
    }
    return parsed.map((entry: any, i: number) => {
      if (!entry || typeof entry !== 'object' || typeof entry.token !== 'string' || !entry.token.trim()) {
        throw new Error(`AGENFK_HUB_SERVICE_TOKENS[${i}] must have a non-empty string "token".`);
      }
      const scopes = entry.scopes === undefined
        ? (['readonly:sync'] as ServiceTokenScope[])
        : Array.isArray(entry.scopes) && entry.scopes.length > 0 && entry.scopes.every(isServiceTokenScope)
          ? (entry.scopes as ServiceTokenScope[])
          : null;
      if (!scopes) {
        throw new Error(
          `AGENFK_HUB_SERVICE_TOKENS[${i}].scopes must be a non-empty array of: ${SERVICE_TOKEN_SCOPES.join(', ')}.`,
        );
      }
      return {
        token: entry.token.trim(),
        orgId: typeof entry.orgId === 'string' && entry.orgId.trim() ? entry.orgId.trim() : defaultOrgId,
        scopes,
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : 'env',
      };
    });
  }

  return trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, i) => {
      const eq = part.indexOf('=');
      const token = (eq === -1 ? part : part.slice(0, eq)).trim();
      if (!token) {
        throw new Error(`AGENFK_HUB_SERVICE_TOKENS entry #${i + 1} has an empty token.`);
      }
      let scopes: ServiceTokenScope[] = ['readonly:sync'];
      if (eq !== -1) {
        const rawScopes = part
          .slice(eq + 1)
          .split('+')
          .map((s) => s.trim())
          .filter(Boolean);
        if (rawScopes.length === 0 || !rawScopes.every(isServiceTokenScope)) {
          throw new Error(
            `AGENFK_HUB_SERVICE_TOKENS entry #${i + 1} has invalid scopes "${part.slice(eq + 1)}". `
            + `Allowed: ${SERVICE_TOKEN_SCOPES.join(', ')}.`,
          );
        }
        scopes = rawScopes as ServiceTokenScope[];
      }
      return { token, orgId: defaultOrgId, scopes, label: 'env' };
    });
}

/** Extract a service token from `Authorization: Bearer <tok>` or `X-Api-Key: <tok>`. */
export function extractServiceToken(req: Request): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const t = auth.slice('Bearer '.length).trim();
    if (t) return t;
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return apiKey.trim();
  }
  return '';
}

function hashesEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reusable Express middleware authenticating a scoped service token (GH-432 / GH-433).
 *
 * Checks static config/env tokens (`config.serviceTokens`) via constant-time hash
 * comparison first, then falls back to the `service_tokens` DB table (non-revoked).
 * Never accepts installation `api_keys` or `ci_tokens`.
 *
 * Responses:
 *  - 401 when missing, unknown, or revoked.
 *  - 403 when valid but lacking `requiredScope`.
 */
export function requireServiceToken(
  ctx: { db: DB; config: Pick<HubServerConfig, 'defaultOrgId' | 'serviceTokens'> },
  requiredScope: ServiceTokenScope,
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = extractServiceToken(req);
      if (!token) {
        res.status(401).json({ error: 'Missing service token' });
        return;
      }

      const tokenHash = hashToken(token);

      // 1. Check static/env-configured service tokens (constant-time comparison).
      const configured = ctx.config.serviceTokens ?? [];
      for (const entry of configured) {
        const entryHash = hashToken(entry.token);
        if (hashesEqual(tokenHash, entryHash)) {
          const scopes: readonly ServiceTokenScope[] =
            entry.scopes && entry.scopes.length > 0 ? entry.scopes : ['readonly:sync'];
          if (!scopes.includes(requiredScope)) {
            res.status(403).json({
              error: `Service token lacks required scope "${requiredScope}"`,
              requiredScope,
            });
            return;
          }
          req.hubServiceToken = {
            orgId: entry.orgId || ctx.config.defaultOrgId,
            tokenHash,
            scopes,
            source: 'env',
            label: entry.label ?? 'env',
          };
          next();
          return;
        }
      }

      // 2. DB-backed `service_tokens` only carry the `svc_` prefix; refuse others without a DB read.
      if (!token.startsWith(SERVICE_TOKEN_PREFIX)) {
        res.status(401).json({ error: 'Invalid or revoked service token' });
        return;
      }

      const row = await ctx.db.get<{
        org_id: string;
        scopes_json: string;
        label: string | null;
        revoked_at: string | null;
        expires_at: string | null;
        last_used_at: string | null;
      }>(
        'SELECT org_id, scopes_json, label, revoked_at, expires_at, last_used_at FROM service_tokens WHERE token_hash = ?',
        [tokenHash],
      );
      const now = Date.now();
      if (!row || row.revoked_at || (row.expires_at && Date.parse(row.expires_at) <= now)) {
        res.status(401).json({ error: 'Invalid or revoked service token' });
        return;
      }

      let scopes: ServiceTokenScope[] = [];
      try {
        const parsed = JSON.parse(row.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.filter(isServiceTokenScope);
      } catch {
        scopes = [];
      }

      if (!scopes.includes(requiredScope)) {
        res.status(403).json({
          error: `Service token lacks required scope "${requiredScope}"`,
          requiredScope,
        });
        return;
      }

      req.hubServiceToken = {
        orgId: row.org_id,
        tokenHash,
        scopes,
        source: 'db',
        label: row.label ?? null,
      };
      if (!row.last_used_at || now - Date.parse(row.last_used_at) >= LAST_USED_EVERY_MS) {
        // For the admin's list only: the request does not depend on it.
        await ctx.db.run('UPDATE service_tokens SET last_used_at = ? WHERE token_hash = ?', [new Date(now).toISOString(), tokenHash])
          .catch((e) => console.warn(`[HUB] could not record a service token's last use: ${(e as Error).message}`));
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export interface IssueServiceTokenOptions {
  scopes: readonly ServiceTokenScope[];
  label?: string | null;
  createdByEmail?: string | null;
  /** Days until it stops working; none when omitted. */
  expiresInDays?: number | null;
}

export interface IssuedServiceToken {
  token: string;
  tokenHashPreview: string;
  scopes: ServiceTokenScope[];
  label: string | null;
  createdAt: string;
  expiresAt: string | null;
}

/** Mint and store a scoped service token in `service_tokens`. Caller receives raw token once. */
export async function issueServiceToken(
  db: DB,
  orgId: string,
  opts: IssueServiceTokenOptions,
): Promise<IssuedServiceToken> {
  const uniqueScopes = [...new Set(opts.scopes.filter(isServiceTokenScope))];
  if (uniqueScopes.length === 0) {
    throw new Error(`At least one valid scope is required (${SERVICE_TOKEN_SCOPES.join(', ')})`);
  }
  const token = generateServiceToken();
  const tokenHash = hashToken(token);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = opts.expiresInDays ? new Date(now + opts.expiresInDays * 86_400_000).toISOString() : null;
  const label = opts.label?.trim() || null;

  await db.run(
    `INSERT INTO service_tokens (token_hash, org_id, scopes_json, label, created_at, created_by_email, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [tokenHash, orgId, JSON.stringify(uniqueScopes), label, createdAt, opts.createdByEmail ?? null, expiresAt],
  );

  return {
    token,
    tokenHashPreview: tokenHash.slice(0, 12),
    scopes: uniqueScopes,
    label,
    createdAt,
    expiresAt,
  };
}

export async function revokeServiceToken(
  db: DB,
  orgId: string,
  tokenHashPreview: string,
): Promise<{ revoked: number } | { ambiguous: number }> {
  const prefix = tokenHashPreview.toLowerCase();
  const matches = await db.all<{ token_hash: string }>(
    'SELECT token_hash FROM service_tokens WHERE org_id = ? AND lower(token_hash) LIKE ? AND revoked_at IS NULL',
    [orgId, `${prefix}%`],
  );
  if (matches.length > 1) return { ambiguous: matches.length };
  if (matches.length === 0) return { revoked: 0 };
  const now = new Date().toISOString();
  await db.run(
    'UPDATE service_tokens SET revoked_at = ? WHERE org_id = ? AND token_hash = ? AND revoked_at IS NULL',
    [now, orgId, matches[0].token_hash],
  );
  return { revoked: 1 };
}

export async function listServiceTokens(db: DB, orgId: string): Promise<Array<{
  tokenHashPreview: string;
  scopes: ServiceTokenScope[];
  label: string | null;
  createdAt: string;
  createdByEmail: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
}>> {
  const rows = await db.all<{
    token_hash: string;
    scopes_json: string;
    label: string | null;
    created_at: string;
    created_by_email: string | null;
    revoked_at: string | null;
    expires_at: string | null;
    last_used_at: string | null;
  }>(
    `SELECT token_hash, scopes_json, label, created_at, created_by_email, revoked_at, expires_at, last_used_at
     FROM service_tokens WHERE org_id = ? ORDER BY created_at DESC`,
    [orgId],
  );
  return rows.map((r) => {
    let scopes: ServiceTokenScope[] = [];
    try {
      const parsed = JSON.parse(r.scopes_json);
      if (Array.isArray(parsed)) scopes = parsed.filter(isServiceTokenScope);
    } catch { scopes = []; }
    return {
      tokenHashPreview: r.token_hash.slice(0, 12),
      scopes,
      label: r.label ?? null,
      createdAt: r.created_at,
      createdByEmail: r.created_by_email ?? null,
      revokedAt: r.revoked_at ?? null,
      expiresAt: r.expires_at ?? null,
      lastUsedAt: r.last_used_at ?? null,
    };
  });
}
