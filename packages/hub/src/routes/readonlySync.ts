import { createHash } from 'crypto';
import { Router, Request, Response } from 'express';
import { HubServerContext } from '../server.js';
import { requireServiceToken } from '../auth/serviceToken.js';
import { getAirlockPolicy } from '../services/airlock.js';
import { resolveEffectiveFlow } from '../services/flowResolution.js';
import { rateLimit, clientIp } from '../util/rateLimit.js';
import { asyncRoute } from '../util/asyncRoute.js';

/**
 * Read-only Hub sync for ephemeral headless workers (GH-432).
 *
 *   GET /v1/readonly/sync[?repo=<remoteUrl>&projectId=<id>]
 *
 * Authenticated via a scoped service token (`readonly:sync`). Returns:
 *  - Effective org Airlock policy (including IOCs and project/repo overrides)
 *  - Active org Flow definitions (resolved active flow, org-available flows, and assignments)
 *  - Deterministic `etag` + `revision` / `iocRevision`
 *
 * Supports `If-None-Match` -> `304 Not Modified`.
 * Strictly read-only: NEVER creates or updates `installations`, `airlock_installations`,
 * `api_keys`, or `events` rows.
 */
export function readonlySyncRouter(ctx: HubServerContext): Router {
  const router = Router();
  const requireToken = requireServiceToken(ctx, 'readonly:sync');
  const perAddress = rateLimit({
    windowMs: 60 * 1000,
    max: 600,
    message: 'Too many read-only sync requests, slow down.',
  });
  const perToken = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    keyFn: (req) => req.hubServiceToken?.tokenHash ?? clientIp(req),
    message: 'Too many read-only sync requests, slow down.',
  });

  router.get(
    '/readonly/sync',
    perAddress,
    requireToken,
    perToken,
    asyncRoute(async (req: Request, res: Response) => {
      const orgId = req.hubServiceToken!.orgId;
      const remoteUrl = typeof req.query.repo === 'string' && req.query.repo.trim() ? req.query.repo.trim() : null;
      const projectId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : null;

      const [airlockView, flowRows, assignmentRows, resolvedActive] = await Promise.all([
        getAirlockPolicy(ctx.db, orgId),
        ctx.db.all<{
          id: string;
          name: string;
          description: string | null;
          definition_json: string;
          version: number;
          updated_at: string | Date | null;
        }>(
          'SELECT id, name, description, definition_json, version, updated_at FROM flows WHERE org_id = ? AND org_available = 1 ORDER BY updated_at DESC, id ASC',
          [orgId],
        ),
        ctx.db.all<{ scope: string; target_id: string; flow_id: string }>(
          "SELECT scope, target_id, flow_id FROM flow_assignments WHERE org_id = ? AND scope IN ('org', 'repo', 'project') ORDER BY scope ASC, target_id ASC",
          [orgId],
        ),
        resolveEffectiveFlow({ db: ctx.db, orgId, remoteUrl, projectId, installationId: null }),
      ]);

      const defaultAssignment = assignmentRows.find((a) => a.scope === 'org' && a.target_id === '');
      const defaultFlowId = defaultAssignment?.flow_id ?? null;

      const available = flowRows.map((r) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = (JSON.parse(r.definition_json) ?? {}) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        return {
          name: r.name,
          description: r.description,
          ...parsed,
          id: r.id,
          version: Number(r.version),
          isDefault: r.id === defaultFlowId,
        };
      });

      const assignments = assignmentRows.map((a) => ({
        scope: a.scope,
        targetId: a.target_id,
        flowId: a.flow_id,
      }));

      const active = resolvedActive
        ? {
            flow: {
              id: resolvedActive.flow.id,
              name: resolvedActive.flow.name,
              description: resolvedActive.flow.description,
              ...((resolvedActive.flow.definition ?? {}) as Record<string, unknown>),
            },
            hubVersion: Number(resolvedActive.flow.version),
            scope: resolvedActive.scope,
            targetId: resolvedActive.targetId,
          }
        : null;

      const fingerprintInput = JSON.stringify({
        orgId,
        airlock: {
          revision: airlockView.revision,
          iocRevision: airlockView.iocRevision,
          updatedAt: airlockView.updatedAt,
          hasPolicy: airlockView.policy !== null,
        },
        flows: {
          defaultFlowId,
          available: flowRows.map((r) => ({
            id: r.id,
            version: Number(r.version),
            updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ''),
          })),
          assignments,
          active: resolvedActive
            ? {
                id: resolvedActive.flow.id,
                version: Number(resolvedActive.flow.version),
                scope: resolvedActive.scope,
                targetId: resolvedActive.targetId,
              }
            : null,
        },
      });
      const digest = createHash('sha256').update(fingerprintInput).digest('hex').slice(0, 16);
      const etag = `W/"${airlockView.revision}:${airlockView.iocRevision}:${digest}"`;

      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'no-cache');
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      res.json({
        orgId,
        revision: airlockView.revision,
        iocRevision: airlockView.iocRevision,
        etag,
        syncedAt: new Date().toISOString(),
        airlock: {
          policy: airlockView.policy,
          revision: airlockView.revision,
          iocRevision: airlockView.iocRevision,
          updatedAt: airlockView.updatedAt,
        },
        flows: {
          active,
          defaultFlowId,
          available,
          assignments,
        },
      });
    }),
  );

  return router;
}
