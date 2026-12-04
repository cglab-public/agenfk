/**
 * Producer / actor classification for Hub telemetry events and receipts (GH-433).
 *
 * - `human`: developer-operated spoke installation (default for existing `/v1/events` and `/v1/receipts`).
 * - `automation`: generic headless / CI / service-token worker (default for `/v1/ingest/autonomous`).
 * - `factory`: autonomous software factory worker (e.g. ASF).
 */
export const ACTOR_KINDS = ['human', 'automation', 'factory'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const DEFAULT_SPOKE_ACTOR_KIND: ActorKind = 'human';
export const DEFAULT_SERVICE_ACTOR_KIND: ActorKind = 'automation';

export function isActorKind(value: unknown): value is ActorKind {
  return typeof value === 'string' && (ACTOR_KINDS as readonly string[]).includes(value);
}

export function parseActorKind(value: unknown): ActorKind | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return isActorKind(trimmed) ? trimmed : null;
}
