/**
 * GH-455: where omp (Oh My Pi, a fork of pi) keeps its sessions.
 *
 * A session is `<agent dir>/sessions/<cwd slug>/<time>_<session id>.jsonl`. A
 * subagent is a session of its own, with its own id, written into its parent's
 * folder under its task's name: `<time>_<parent id>/<Task>.jsonl`. So the parent
 * is read from the path, and the subagent's own id only from the file.
 *
 * Not covered: a folder moved with PI_CODING_AGENT_DIR (pi reads the same
 * variable, so it does not say whose sessions are there) or with XDG_DATA_HOME.
 */
import * as fs from 'fs';
import * as path from 'path';

/** The agent dirs omp uses: the default one, then each named profile's (`omp --profile`). */
export function ompAgentDirs(home: string, env: Record<string, string | undefined> = process.env): string[] {
  const base = path.join(home, env.PI_CONFIG_DIR?.trim() || '.omp');
  let profiles: string[] = [];
  try {
    profiles = fs.readdirSync(path.join(base, 'profiles'), { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => path.join(base, 'profiles', e.name)).sort();
  } catch { /* no profiles */ }
  return [base, ...profiles].map((dir) => path.join(dir, 'agent'));
}

export function ompSessionRoots(home: string, env: Record<string, string | undefined> = process.env): string[] {
  return ompAgentDirs(home, env).map((dir) => path.join(dir, 'sessions'));
}

/** The sessions a transcript's folders belong to, nearest first; none for a session a person started. */
export function ompParentSessionIds(file: string): string[] {
  return path.dirname(file).split(path.sep).reverse()
    .map((dir) => /^\d{4}-\d{2}-\d{2}T[\dZ-]+_([A-Za-z0-9-]{1,128})$/.exec(dir)?.[1])
    .filter((id): id is string => !!id);
}

/** Room for the title omp keeps ahead of the session header. */
const HEADER_BYTES = 64 * 1024;

/** A transcript's session header: its own id, and the transcript of the session that started it. */
function ompHeader(file: string): { id: string | null; parent: string | null } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(HEADER_BYTES);
    const text = head.toString('utf8', 0, fs.readSync(fd, head, 0, HEADER_BYTES, 0));
    for (const line of text.split('\n')) {
      let r: any;
      try { r = JSON.parse(line); } catch { continue; }
      if (r?.type !== 'session') continue;
      return { id: typeof r.id === 'string' ? r.id : null, parent: typeof r.parentSession === 'string' ? r.parentSession : null };
    }
  } catch { /* gone or unreadable */ } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return { id: null, parent: null };
}

/**
 * The sessions above a subagent's, nearest first; none for a session a person
 * started. omp keeps a helper's helper in the same folder as the helper (the
 * first session's), so who started whom is only in the headers. They are followed
 * within that folder and its session alone; where they end, the folder's is last.
 */
export function ompParentChain(file: string): string[] {
  const above = ompParentSessionIds(file);
  if (!above.length) return [];
  const dir = path.dirname(file);
  const ids: string[] = [];
  const seen = new Set([path.basename(file)]);
  let { parent } = ompHeader(file);
  // Matched by name: the folder may be reached by another path than the one omp wrote.
  while (parent && path.basename(path.dirname(parent)) === path.basename(dir) && !seen.has(path.basename(parent))) {
    seen.add(path.basename(parent));
    const next = ompHeader(path.join(dir, path.basename(parent)));
    if (next.id) ids.push(next.id);
    parent = next.parent;
  }
  return [...ids, ...above];
}
