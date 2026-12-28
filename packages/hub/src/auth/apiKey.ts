import { createHash, randomBytes } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { DB } from '../db.js';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateApiKey(): string {
  // 32 bytes = 256 bits of entropy. Prefixed for visual disambiguation.
  return 'agk_' + randomBytes(32).toString('hex');
}

export interface ApiKeyContext {
  orgId: string;
  tokenHash: string;
  /** Installation id bound to this token at issue time (magic-link / device / self-enroll flow). NULL for legacy tokens. */
  installationId?: string | null;
  /** Member who owns this key (Phase 2 self-enrollment). NULL for legacy/admin-issued keys. */
  userId?: string | null;
  /** That member's role now; null for a key no member owns. */
  memberRole?: string | null;
  /** Canonical lowercased email of the owning member when userId is set. */
  memberEmail?: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    hubApiKey?: ApiKeyContext;
  }
}

export function requireApiKey(db: DB) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Missing bearer token' });
        return;
      }
      const token = auth.slice('Bearer '.length).trim();
      if (!token) {
        res.status(401).json({ error: 'Missing bearer token' });
        return;
      }
      const tokenHash = hashToken(token);
      const row = await db.get<{
        org_id: string;
        revoked_at: string | Date | null;
        installation_id: string | null;
        user_id: string | null;
        expires_at: string | Date | null;
        member_email: string | null;
        member_role: string | null;
        member_active: number | null;
        member_org_id: string | null;
      }>(
        `SELECT k.org_id, k.revoked_at, k.installation_id, k.user_id, k.expires_at,
                u.email AS member_email, u.role AS member_role, u.active AS member_active, u.org_id AS member_org_id
           FROM api_keys k
           LEFT JOIN users u ON u.id = k.user_id
          WHERE k.token_hash = ?`,
        [tokenHash],
      );
      if (!row || row.revoked_at) {
        res.status(401).json({ error: 'Invalid or revoked token', code: 'token_invalid' });
        return;
      }
      if (row.expires_at) {
        const expMs = new Date(row.expires_at).getTime();
        if (!Number.isFinite(expMs) || expMs <= Date.now()) {
          res.status(401).json({
            error: 'Token expired; run `agenfk hub login` to sign in again',
            code: 'token_expired',
          });
          return;
        }
      }
      if (row.user_id) {
        if (!row.member_email || !Number(row.member_active) || row.member_org_id !== row.org_id) {
          res.status(401).json({ error: 'Member account is inactive or removed; token rejected', code: 'member_inactive' });
          return;
        }
      }
      req.hubApiKey = {
        orgId: row.org_id,
        tokenHash,
        installationId: row.installation_id ?? null,
        userId: row.user_id ?? null,
        memberRole: row.member_role ?? null,
        memberEmail: row.member_email ? row.member_email.trim().toLowerCase() : null,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export interface IssueApiKeyOptions {
  installationId?: string | null;
  osUser?: string | null;
  gitName?: string | null;
  gitEmail?: string | null;
  userId?: string | null;
  expiresAt?: string | null;
}

/** Insert an API key row. Returns the raw token (caller must show it once). */
export async function issueApiKey(
  db: DB,
  orgId: string,
  label?: string,
  bind: IssueApiKeyOptions = {},
): Promise<string> {
  const token = generateApiKey();
  await db.run(
    'INSERT INTO api_keys (token_hash, org_id, label, installation_id, os_user, git_name, git_email, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      hashToken(token),
      orgId,
      label ?? null,
      bind.installationId ?? null,
      bind.osUser ?? null,
      bind.gitName ?? null,
      bind.gitEmail ?? null,
      bind.userId ?? null,
      bind.expiresAt ?? null,
    ],
  );
  return token;
}
