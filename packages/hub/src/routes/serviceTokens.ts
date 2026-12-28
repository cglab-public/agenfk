import { Router, Request, Response } from 'express';
import { HubServerContext } from '../server.js';
import { requireAdmin } from '../auth/session.js';
import {
  SERVICE_TOKEN_SCOPES,
  isServiceTokenScope,
  issueServiceToken,
  listServiceTokens,
  revokeServiceToken,
  type IssueServiceTokenOptions,
} from '../auth/serviceToken.js';
import { asyncRoute } from '../util/asyncRoute.js';

const MAX_LABEL = 200;
const MAX_DAYS = 3650;

/** What a create asks for, or why it is refused. */
function parseCreate(body: any): IssueServiceTokenOptions | { error: string } {
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (!label || label.length > MAX_LABEL) return { error: `label is required, up to ${MAX_LABEL} characters: say what the token is for.` };
  const scopes = body.scopes ?? ['readonly:sync'];
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(isServiceTokenScope)) {
    return { error: `scopes must be a non-empty list of: ${SERVICE_TOKEN_SCOPES.join(', ')}.` };
  }
  const days = body.expiresInDays ?? null;
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) {
    return { error: `expiresInDays must be a whole number from 1 to ${MAX_DAYS}.` };
  }
  return { label, scopes, expiresInDays: days };
}

/** Service tokens an admin manages (GH-432): mounted at /v1/admin/service-tokens, session + admin role on every route. */
export function serviceTokensAdminRouter(ctx: HubServerContext): Router {
  const router = Router();
  const guard = requireAdmin(ctx.config.sessionSecret, ctx.db);

  router.get('/', guard, asyncRoute(async (req: Request, res: Response) => {
    res.json({ tokens: await listServiceTokens(ctx.db, req.session!.orgId) });
  }));

  router.post('/', guard, asyncRoute(async (req: Request, res: Response) => {
    const asked = parseCreate(req.body);
    if ('error' in asked) {
      res.status(400).json(asked);
      return;
    }
    const user = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session!.userId]);
    // The token is shown once, here; the hub keeps only its hash.
    res.status(201).json(await issueServiceToken(ctx.db, req.session!.orgId, { ...asked, createdByEmail: user?.email ?? null }));
  }));

  router.delete('/:tokenHashPreview', guard, asyncRoute(async (req: Request, res: Response) => {
    const preview = String(req.params.tokenHashPreview);
    // Hex only: a '%' would be a LIKE wildcard revoking another token (CGLAB-75).
    if (!/^[0-9a-f]{8,64}$/i.test(preview)) {
      res.status(400).json({ error: 'tokenHashPreview must be 8-64 hexadecimal characters — a prefix of the token hash, not a pattern.' });
      return;
    }
    const result = await revokeServiceToken(ctx.db, req.session!.orgId, preview);
    if ('ambiguous' in result) {
      res.status(409).json({
        error: `"${preview}" matches ${result.ambiguous} live service tokens. Use a longer prefix to name just one.`,
        matches: result.ambiguous,
      });
      return;
    }
    res.json(result);
  }));

  return router;
}
