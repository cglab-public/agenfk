/**
 * GH-458 — the terminal board's data: load once, reload on the server's
 * `items_updated` event, and poll only while the socket is down.
 *
 * Reloads never overlap: a burst of events during a load is folded into one
 * more load after it. A failed load is reported and the last good data stays
 * on screen.
 */

export interface SocketLike {
  on(event: string, fn: (...args: any[]) => void): void;
  close(): void;
}

export interface BoardSourceOptions<T> {
  load: () => Promise<T>;
  connect: () => SocketLike | null;
  onData: (data: T) => void;
  onError: (err: Error) => void;
  /** Called with true when live updates arrive over the socket, false while polling. */
  onLive?: (live: boolean) => void;
  /** A run event for a card: an agent is working on it (itemId, event time in ms). */
  onRunEvent?: (itemId: string, at: number) => void;
  pollMs?: number;
}

export interface BoardSource {
  ready: Promise<void>;
  reload(): void;
  stop(): void;
}

export function createBoardSource<T>(opts: BoardSourceOptions<T>): BoardSource {
  const pollMs = opts.pollMs ?? 5000;
  let loading = false;
  let again = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const runLoad = async (): Promise<void> => {
    if (stopped) return;
    if (loading) { again = true; return; }
    loading = true;
    try {
      const data = await opts.load();
      if (!stopped) opts.onData(data);
    } catch (e: any) {
      if (!stopped) opts.onError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      loading = false;
    }
    if (again) { again = false; await runLoad(); }
  };

  const startPolling = () => {
    if (timer || stopped) return;
    timer = setInterval(() => { void runLoad(); }, pollMs);
  };
  const stopPolling = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };

  let socket: SocketLike | null = null;
  try {
    socket = opts.connect();
  } catch {
    socket = null;
  }
  if (socket) {
    // Every connect reloads, the first one too: an event sent between the
    // initial load and the connect would otherwise be missed, and polling stops
    // here. The load is coalesced with any already running.
    socket.on('connect', () => {
      stopPolling();
      opts.onLive?.(true);
      void runLoad();
    });
    const down = () => { opts.onLive?.(false); startPolling(); };
    socket.on('disconnect', down);
    socket.on('connect_error', down);
    socket.on('items_updated', () => { void runLoad(); });
    socket.on('run:event', (p: any) => {
      if (!p?.itemId || stopped) return;
      const at = Date.parse(p?.event?.ts ?? '');
      opts.onRunEvent?.(String(p.itemId), Number.isFinite(at) ? at : Date.now());
    });
  }
  // Until the socket says it is connected, poll.
  startPolling();

  const ready = runLoad();
  return {
    ready,
    reload: () => { void runLoad(); },
    stop: () => {
      stopped = true;
      stopPolling();
      socket?.close();
    },
  };
}
