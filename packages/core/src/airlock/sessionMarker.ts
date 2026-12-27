/**
 * SX-1 (8dd7c7c0): the marker the launcher's proxy puts on every request an
 * Airlock sandbox sends to the AgEnFK server. `v1.<nonce>.<HMAC-SHA256(key, nonce)>`,
 * keyed with the Airlock report token: the sandbox cannot read that token, so the
 * agent cannot mint a marker, and the server checks one with the same token and
 * keeps no state. The nonce names the launch, and the project the launch was
 * made for (PO-1, airlockLaunchNonce), signed with it, so the server judges
 * a sandbox's tool calls under that project and the agent cannot pick another.
 * It also says when the launch requires enforce (GH-432, --require-enforce).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const AIRLOCK_SESSION_HEADER = 'x-agenfk-airlock-session';

const MARKER = /^v1\.([A-Za-z0-9_-]{1,200})\.([0-9a-f]{64})$/;
const macOf = (key: string, nonce: string): string =>
  createHmac('sha256', key).update(`airlock-session:${nonce}`).digest('hex');

const PROJECT_ID = /^[A-Za-z0-9-]{1,128}$/;
const LAUNCH_NONCE = /^[A-Za-z0-9-]+(_e)?_(?:p([A-Za-z0-9-]{1,128})|n)$/;

/**
 * A launch's nonce, saying which project it was made for: `<random>_p<id>`, or
 * `<random>_n` for none (an id the marker cannot carry counts as none, and the
 * launcher asks for the org's policy then). A launch that requires enforce has `_e`
 * after `<random>`; a server from before it refuses that marker as one it cannot read.
 */
export function airlockLaunchNonce(
  projectId: string | null,
  random: string = randomBytes(16).toString('hex'),
  opts: { requireEnforce?: boolean } = {},
): string {
  const launch = opts.requireEnforce ? `${random}_e` : random;
  return projectId && PROJECT_ID.test(projectId) ? `${launch}_p${projectId}` : `${launch}_n`;
}

/** Was this verified launch nonce made for a launch that requires enforce? */
export function airlockMarkerRequiresEnforce(nonce: string): boolean {
  return LAUNCH_NONCE.exec(nonce)?.[1] !== undefined;
}

/**
 * The project a verified launch nonce was made for: its id, null for a launch
 * made outside any project, undefined for a nonce that says neither (a launcher
 * from before PO-1), which the server refuses rather than guess.
 */
export function airlockMarkerProject(nonce: string): string | null | undefined {
  const m = LAUNCH_NONCE.exec(nonce);
  return m ? (m[2] ?? null) : undefined;
}

export function mintAirlockSessionMarker(key: string, nonce: string = randomBytes(16).toString('hex')): string {
  if (!key) throw new Error('an Airlock session marker needs the report token');
  return `v1.${nonce}.${macOf(key, nonce)}`;
}

/** The launch's nonce when `value` is a marker made with `key`; null otherwise. */
export function verifyAirlockSessionMarker(key: string | null | undefined, value: unknown): string | null {
  if (!key || typeof value !== 'string') return null;
  const m = MARKER.exec(value);
  if (!m) return null;
  const expected = Buffer.from(macOf(key, m[1]), 'hex');
  const given = Buffer.from(m[2], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? m[1] : null;
}
