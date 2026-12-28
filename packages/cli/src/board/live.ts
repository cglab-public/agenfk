/**
 * GH-458 — which cards an agent is working on right now.
 *
 * The web board's rule (packages/ui/src/liveAgents.ts): a card is live while
 * its last run event is under 90 seconds old. Recency, never AgentRun.status -
 * the hook never closes a run, so `running` stays true forever and says
 * nothing. Events arrive over the socket as `run:event`; a board opened
 * mid-run is seeded from the latest event of each recent run.
 */

export const LIVE_TTL_MS = 90_000;

export interface LiveTracker {
  /** Record activity on a card at `at` (ms). An older event never moves it back. */
  touch(itemId: string, at: number): void;
  /** Cards live now. */
  ids(): string[];
}

export function createLiveTracker(now: () => number = Date.now): LiveTracker {
  const last = new Map<string, number>();
  return {
    touch(itemId, at) {
      if (!itemId || !Number.isFinite(at)) return;
      if ((last.get(itemId) ?? -Infinity) < at) last.set(itemId, at);
    },
    ids() {
      const t = now();
      for (const [id, at] of last) if (t - at >= LIVE_TTL_MS) last.delete(id);
      return [...last.keys()];
    },
  };
}

interface RunLike { id: string; itemId: string; status?: string; startedAt?: string }

/** Runs older than this are not asked about: their event lists only grow. */
const SEED_WINDOW_MS = 24 * 60 * 60 * 1000;
const SEED_MAX_RUNS = 20;

/** The cards whose runs had an event within the TTL, with that event's time. */
export async function seedLive(
  runs: RunLike[],
  fetchEvents: (runId: string) => Promise<Array<{ ts?: string }>>,
  now: number = Date.now(),
): Promise<Array<{ itemId: string; at: number }>> {
  const recent = runs
    .filter(r => r.itemId && r.status === 'running' && now - Date.parse(r.startedAt ?? '') < SEED_WINDOW_MS)
    // The API lists oldest first: cap from the newest end, or the agent at work now is cut.
    .sort((a, b) => Date.parse(b.startedAt ?? '') - Date.parse(a.startedAt ?? ''))
    .slice(0, SEED_MAX_RUNS);
  const found = await Promise.all(
    recent.map(async r => {
      try {
        const events = await fetchEvents(r.id);
        const at = Math.max(...events.map(e => Date.parse(e.ts ?? '')).filter(Number.isFinite));
        return Number.isFinite(at) && now - at < LIVE_TTL_MS ? { itemId: r.itemId, at } : null;
      } catch {
        return null;
      }
    }),
  );
  return found.filter((x): x is { itemId: string; at: number } => x !== null);
}
