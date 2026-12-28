/**
 * GH-458 — `agenfk ui --terminal`: the terminal side. Owns the TTY (alternate screen,
 * raw keys, resize) and the server (REST for data, Socket.io for changes); the
 * pure parts are model / render / keys / source.
 */
import { isInteractive } from './tty';
import axios from 'axios';
import { spawn } from 'child_process';
import { buildBoard, type BoardFlow, type BoardItem } from './model';
import { renderBoard } from './render';
import { initialView, type BoardView } from './keys';
import { createBoardController } from './controller';
import { createLiveTracker, seedLive } from './live';
import { createBoardSource, type SocketLike } from './source';
import { copyText } from './clipboard';

interface Project { id: string; name?: string }

export interface RunBoardOptions {
  apiUrl: string;
  projectId: string;
  filter?: string;
  /** Print the board once and exit: for pipes, scripts and agents. */
  once?: boolean;
  /** argv to re-run the CLI itself (for `o`, which delegates to `agenfk ui --open`). */
  selfArgv: string[];
}

const HTTP = { timeout: 8000 };

async function loadBoardData(apiUrl: string, projectId: string): Promise<{ flow: BoardFlow; items: BoardItem[] }> {
  const [flowRes, itemsRes] = await Promise.all([
    axios.get(`${apiUrl}/projects/${encodeURIComponent(projectId)}/flow`, HTTP),
    axios.get(`${apiUrl}/items`, { ...HTTP, params: { projectId } }),
  ]);
  return { flow: { steps: flowRes.data?.steps ?? [] }, items: Array.isArray(itemsRes.data) ? itemsRes.data : [] };
}

async function loadProjects(apiUrl: string): Promise<Project[]> {
  const { data } = await axios.get(`${apiUrl}/projects`, HTTP);
  return Array.isArray(data) ? data : [];
}

export { parseKeys } from './keys-input';

export async function runBoard(opts: RunBoardOptions): Promise<void> {
  let projectId = opts.projectId;

  if (opts.once || !isInteractive({ stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY, term: process.env.TERM })) {
    const data = await loadBoardData(opts.apiUrl, projectId);
    const projects = await loadProjects(opts.apiUrl).catch(() => [] as Project[]);
    const board = buildBoard(data.flow, data.items, { filter: opts.filter ?? '' });
    const view: BoardView = { ...initialView(board), filter: opts.filter ?? '' };
    const width = process.stdout.columns || Number(process.env.COLUMNS) || 100;
    const title = projects.find(x => x.id === projectId)?.name ?? projectId.slice(0, 8);
    const lines = renderBoard(board, view, { width, height: 10_000, title });
    process.stdout.write(lines.slice(0, -1).join('\n') + '\n');
    return;
  }

  const out = process.stdout;
  let restored = false;
  let quit = () => {};
  let source: ReturnType<typeof createBoardSource> | null = null;

  const ctl = createBoardController({
    write: frame => { if (!restored) out.write(frame); },
    size: () => ({ width: out.columns || 80, height: out.rows || 24 }),
    fetchItem: async id => (await axios.get(`${opts.apiUrl}/items/${encodeURIComponent(id)}`, HTTP)).data,
    onEffect: e => {
      if (e.kind === 'quit') quit();
      else if (e.kind === 'open') openOnWeb(e.itemId);
      else if (e.kind === 'copy') void copyId(e.itemId);
      else if (e.kind === 'project') switchProject();
      else if (e.kind === 'refresh') source?.reload();
    },
  });
  ctl.setFilter(opts.filter ?? '');

  const connect = (): SocketLike | null => {
    try {
      // Loaded lazily: a piped board and every other command never pay for it.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { io } = require('socket.io-client');
      return io(opts.apiUrl, { transports: ['websocket'], reconnection: true, reconnectionDelayMax: 10_000 });
    } catch {
      return null;
    }
  };

  let live = false;
  const makeSource = () =>
    createBoardSource({
      load: () => loadBoardData(opts.apiUrl, projectId),
      connect,
      onData: d => { ctl.setStatus(live ? 'live' : 'polling'); ctl.setData(d); },
      onError: e => ctl.setStatus(`server unreachable: ${e.message}`),
      onLive: l => { live = l; ctl.setStatus(l ? 'live' : 'polling'); },
      onRunEvent: (itemId, at) => { working.touch(itemId, at); ctl.setLive(new Set(working.ids())); },
    });

  // Cards an agent is working on now: run events, seeded from recent runs.
  const working = createLiveTracker();
  const seedWorking = () =>
    axios
      .get(`${opts.apiUrl}/agent-runs`, { ...HTTP, params: { projectId, status: 'running' } })
      .then(r => seedLive(Array.isArray(r.data) ? r.data : [], async id => (await axios.get(`${opts.apiUrl}/agent-runs/${encodeURIComponent(id)}/events`, HTTP)).data))
      .then(found => { for (const f of found) working.touch(f.itemId, f.at); ctl.setLive(new Set(working.ids())); })
      .catch(() => {});
  // Turns the spinner, and lets a card go quiet 90s after its last event with no event to say so.
  const spin = setInterval(() => { ctl.setLive(new Set(working.ids())); ctl.tick(); }, 400);

  let projects: Project[] = [];
  const setProjectTitle = () => ctl.setTitle(projects.find(x => x.id === projectId)?.name ?? projectId.slice(0, 8));

  function openOnWeb(itemId: string) {
    const [node, script] = opts.selfArgv;
    const child = spawn(node, [script, 'ui', '--open', itemId, '--details'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    ctl.setStatus(`opened ${itemId.slice(0, 8)} on the web board`);
  }

  async function copyId(itemId: string) {
    const to = await copyText(itemId, { write: s => { if (!restored) out.write(s); } });
    // A terminal does not say whether it took it: do not claim it did.
    ctl.setStatus(to === 'system' ? `copied ${itemId.slice(0, 8)}` : `sent ${itemId.slice(0, 8)} to the terminal's clipboard`);
  }

  function switchProject() {
    if (projects.length < 2) { ctl.setStatus('no other project'); return; }
    const i = projects.findIndex(p => p.id === projectId);
    projectId = projects[(i + 1) % projects.length].id;
    source?.stop();
    live = false;
    setProjectTitle();
    ctl.clearData();
    ctl.setStatus('connecting…');
    source = makeSource();
    void seedWorking();
  }

  let done!: () => void;
  const finished = new Promise<void>(r => { done = r; });
  const onData = (buf: Buffer) => ctl.input(buf.toString('utf8'));
  const onResize = () => ctl.repaintAll();
  // Mouse: button presses and the wheel (1000), reported as SGR coordinates (1006).
  const MOUSE_ON = '\u001b[?1000h\u001b[?1006h';
  const MOUSE_OFF = '\u001b[?1006l\u001b[?1000l';
  const restore = () => {
    if (restored) return;
    restored = true;
    ctl.close();
    clearInterval(spin);
    source?.stop();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    out.write(MOUSE_OFF + '\u001b[?25h\u001b[?1049l');
  };
  quit = () => { process.stdin.off('data', onData); out.off('resize', onResize); restore(); done(); };

  out.write('\u001b[?1049h\u001b[?25l' + MOUSE_ON);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', onData);
  out.on('resize', onResize);
  process.once('SIGTERM', quit);
  // A crash must not leave the user's terminal raw, on the alternate screen, or reporting the mouse.
  process.once('exit', restore);
  ctl.setTitle(projectId.slice(0, 8));
  source = makeSource();
  void seedWorking();
  loadProjects(opts.apiUrl).then(p => { projects = p; setProjectTitle(); }).catch(() => {});
  await source.ready;
  await finished;
}
