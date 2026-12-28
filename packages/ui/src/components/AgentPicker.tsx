/**
 * Which agent a terminal launches (CGLAB-169).
 *
 * The Installed / Not installed split is the feature, not styling. Without it
 * an agent the user does not have looks exactly like one they do; they pick it
 * and the terminal opens onto "command not found", which reads as a broken app
 * rather than as a missing install. Showing the absent ones is only worth doing
 * if the row also says how to get them — otherwise the user is told they are
 * stuck and nothing more.
 *
 * The ids here are the wire format the main process matches against its closed
 * list. Labels are for people and are never sent anywhere.
 */
import React from 'react';
import { clsx } from 'clsx';
import { AGENT_LABELS } from '../agentLabels';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';
import { AgentIcon } from './AgentIcon';

export interface AgentInfo {
  readonly id: string;
  readonly label: string;
  readonly installed: boolean;
  /**
   * Where it is installed, on Windows with WSL (INFRA-425). `wsl` null means
   * not probed, and `installed` is then the whole answer.
   */
  readonly availability?: { readonly windows: boolean; readonly wsl: boolean | null };
  /**
   * Whether this agent has a flag to skip its own permission prompts.
   *
   * Reported by the main process rather than assumed, so the UI can disable the
   * toggle with a reason instead of offering a control that quietly does
   * nothing — which would tell the user the safety rails are off when they are
   * not.
   */
  readonly supportsAutoApprove?: boolean;
}

export interface AgentPickerProps {
  readonly value: string;
  readonly onChange: (agentId: string) => void;
  readonly listAgents: () => Promise<AgentInfo[]>;
  /**
   * Detect again, ignoring what is remembered. Absent, there is no "Check
   * again": a browser has nothing to look for.
   */
  readonly refreshAgents?: () => Promise<AgentInfo[]>;
  /** The directory the terminal will open in, when known: it picks Windows or WSL. */
  readonly directory?: string;
}

/** Mirrors isLinuxPath in the desktop's wsl.ts: only a Linux path runs in WSL. */
const isLinuxDir = (p: string): boolean => p.startsWith('/');

/**
 * Whether `agent` can launch for `directory`, and when only one side has it,
 * where. Without a directory the row stays selectable and only hints where.
 */
function reach(agent: AgentInfo, directory?: string): { ok: boolean; only?: 'WSL' | 'Windows' } {
  const a = agent.availability;
  // `== null`: an older or hand-built payload may carry `wsl: undefined`.
  if (!a || a.wsl == null) return { ok: agent.installed };
  if (directory) {
    const linux = isLinuxDir(directory);
    const ok = linux ? a.wsl : a.windows;
    // Installed on the other side is not "Not installed": say where it is.
    const elsewhere = linux ? a.windows : a.wsl;
    return ok || !elsewhere ? { ok } : { ok, only: linux ? 'Windows' : 'WSL' };
  }
  if (a.windows && a.wsl) return { ok: true };
  // No project to say where it runs: stay selectable, as before, and hint where
  // it lives. The launch refuses a mismatch with its own message.
  if (a.wsl) return { ok: agent.installed, only: 'WSL' };
  if (a.windows) return { ok: agent.installed, only: 'Windows' };
  return { ok: false };
}

/** How to get each agent. Shown on the rows the user cannot pick. */
const INSTALL_HINT: Record<string, string> = {
  pi: 'Install from pi.dev',
  omp: 'Install from omp.sh',
  'claude-code': 'Install with: npm i -g @anthropic-ai/claude-code',
  codex: 'Install with: npm i -g @openai/codex',
  gemini: 'Install with: npm i -g @google/gemini-cli',
};

/**
 * Labels for the trigger before detection has answered.
 *
 * The button has to render on first paint, and detection can take a moment —
 * on macOS it may spawn a login shell to get a usable PATH. Showing the raw id
 * until then, and swapping to a label a beat later, is a visible flicker on
 * every open. Presentation only: the ids are the contract with the main
 * process, and these strings are never sent anywhere.
 */
const FALLBACK_LABELS = AGENT_LABELS;

/** A machine where detection failed is not a machine with no terminal. */
const SHELL_FALLBACK: AgentInfo[] = [{ id: 'shell', label: 'Shell', installed: true }];

/**
 * How many agents it takes before a list becomes a haystack.
 *
 * Above this the dropdown grows a search; at or below it, the list IS the
 * answer. Chosen against the product rather than as a round number: five ship
 * today, and a sixth would still fit on screen.
 */
export const SEARCHABLE_AT = 8;

export function AgentPicker({ value, onChange, listAgents, refreshAgents, directory }: AgentPickerProps): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  /*
   * Where the menu goes on SCREEN, because it no longer lives inside the
   * panel that owns the button.
   *
   * Absolutely positioned inside its own wrapper, the menu was clipped by the
   * first scrolling ancestor — in the Ask AgEnFK panel that is the dialog
   * itself (`overflow-auto`), so the list was cut off mid-row. A portal is the
   * only fix that does not depend on every future container agreeing to let it
   * out.
   */
  const [anchor, setAnchor] = React.useState<{ top: number; left: number; width: number } | null>(null);
  const buttonRef = React.useRef<HTMLButtonElement>(null);

  const place = React.useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor({ top: rect.bottom + 6, left: rect.left, width: rect.width });
  }, []);

  const menuRef = React.useRef<HTMLDivElement>(null);

  // Re-measured on scroll and resize: a fixed menu that keeps its first
  // position detaches from its button the moment anything moves.
  React.useEffect(() => {
    if (!open) return;
    place();

    /*
     * DISMISSAL, which a portal needs and an absolutely-positioned menu got
     * away without.
     *
     * While this menu lived inside its own wrapper it was clipped by the
     * panel, and clicking anywhere else landed on something that took focus.
     * As a portal at z-60 it paints ABOVE the modal it belongs to, so without
     * this you could open it, click the project picker, and stand there with
     * two listboxes open — the only ways out being to re-click this button,
     * choose an agent, or press Escape with focus inside the menu.
     *
     * The button AND the menu count as inside: the menu is a portal in the
     * DOM, not in the idea of this control.
     */
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    /*
     * Escape at the document, in CAPTURE, and stopped here. The React handler
     * on the menu only fires when focus is inside it, and it cannot stop the
     * panel's own document listener — so Escape either did nothing or closed
     * the whole screen behind the menu.
     */
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };

    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, place]);
  const [agents, setAgents] = React.useState<AgentInfo[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [checking, setChecking] = React.useState(false);

  /*
   * Someone who installs an agent with the app open - the reported case - had
   * no way to make the picker look again short of a restart. A failure keeps
   * the list it had: "nothing changed" is truer than an empty picker.
   */
  const checkAgain = (): void => {
    if (!refreshAgents || checking) return;
    setChecking(true);
    refreshAgents()
      .then(found => setAgents(found))
      .catch(() => {})
      .finally(() => setChecking(false));
  };

  // On mount, not on open: the trigger shows the chosen agent's label, and
  // waiting for the first click to find out what it is means the button reads
  // as a raw id until then.
  React.useEffect(() => {
    if (agents) return;
    let cancelled = false;
    setLoading(true);
    listAgents()
      .then(found => { if (!cancelled) setAgents(found); })
      .catch(() => { if (!cancelled) setAgents(SHELL_FALLBACK); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [agents, listAgents]);

  const all = agents ?? [];
  const current = all.find(a => a.id === value);
  const matches = (a: AgentInfo): boolean =>
    a.label.toLowerCase().includes(query.trim().toLowerCase());

  const installed = all.filter(a => reach(a, directory).ok && matches(a));
  const missing = all.filter(a => !reach(a, directory).ok && matches(a));

  const choose = (agent: AgentInfo): void => {
    // A row that cannot work is informative, not selectable.
    if (!reach(agent, directory).ok) return;
    onChange(agent.id);
    setOpen(false);
    setQuery('');
  };

  const onMenuKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      return;
    }
    const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    // Only the selectable rows take focus: landing on a disabled one is a dead
    // end a keyboard user then has to arrow back out of.
    const rows = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])') ?? [],
    );
    if (!rows.length) return;

    if (delta !== 0) {
      event.preventDefault();
      const at = rows.indexOf(document.activeElement as HTMLElement);
      rows[(at + delta + rows.length) % rows.length].focus();
      return;
    }
    if (event.key === 'Enter') {
      const focused = document.activeElement as HTMLElement | null;
      const id = focused?.getAttribute('data-agent-id');
      const agent = all.find(a => a.id === id);
      if (agent) {
        event.preventDefault();
        choose(agent);
      }
    }
  };

  const Row = ({ agent }: { agent: AgentInfo }): React.ReactElement => {
    const { ok, only } = reach(agent, directory);
    return (
    <div
      role="option"
      aria-selected={agent.id === value}
      aria-disabled={!ok}
      data-agent-id={agent.id}
      tabIndex={ok ? -1 : undefined}
      onClick={() => choose(agent)}
      className={clsx(
        'flex items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-sm outline-none',
        ok
          ? 'cursor-pointer text-ink hover:bg-canvas focus:bg-canvas'
          : 'cursor-default text-ink-tertiary',
      )}
    >
      <AgentIcon agentId={agent.id} size={18} />
      <span className="flex-1 truncate">{agent.label}</span>
      {(!ok || only) && (
        <span className="shrink-0 text-[11px] text-ink-tertiary">
          {only ? `${only} only` : (INSTALL_HINT[agent.id] ?? 'Not installed')}
        </span>
      )}
      {agent.id === value && ok && <Check size={15} className="shrink-0 text-accent-ink" />}
    </div>
  );
  };

  return (
    <div className="relative">
      <button
        type="button"
        ref={buttonRef}
        onClick={() => { place(); setOpen(o => !o); }}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-xl border border-border-soft bg-canvas px-3 py-2.5 text-sm text-ink transition-colors hover:border-accent"
      >
        <AgentIcon agentId={value} size={18} />
        <span className="flex-1 text-left">{current?.label ?? FALLBACK_LABELS[value] ?? value}</span>
        <ChevronDown size={16} className="shrink-0 text-ink-tertiary" />
      </button>

      {open && anchor && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          onKeyDown={onMenuKeyDown}
          style={{ position: 'fixed', top: anchor.top, left: anchor.left, minWidth: Math.max(anchor.width, 224) }}
          className="z-[60] max-h-[22rem] origin-top animate-[popIn_120ms_cubic-bezier(0.2,0,0,1)] overflow-y-auto rounded-xl border border-border-soft bg-surface p-2 shadow-2xl scrollbar-slim motion-reduce:animate-none"
        >
          {/*
            * A SEARCH ONLY WHEN THERE IS SOMETHING TO SEARCH THROUGH.
            *
            * The product ships a handful of agents — claude, codex, pi, gemini,
            * a shell — and they all fit on screen at once. A search box over a
            * list you can already read in full is a field between the person
            * and the thing they came for: the first report of this was "it is
            * only showing claude", from someone looking at a filter where a
            * list was expected.
            */}
          {all.length > SEARCHABLE_AT && (
          <div className="relative mb-2">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-tertiary" />
            <input
              autoFocus
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search agents..."
              className="w-full rounded-lg border border-border-soft bg-canvas py-2 pl-8 pr-3 text-sm text-ink outline-none focus:border-accent focus:ring-2 focus:ring-focus-ring"
            />
          </div>
          )}

          {loading && !agents && (
            <div className="px-2.5 py-3 text-sm text-ink-tertiary">Looking for installed agents…</div>
          )}

          {/* Headings only where there is something under them. */}
          {installed.length > 0 && (
            <div role="group" aria-label="Installed">
              <div className="px-2.5 pb-1 pt-1.5 text-xs font-medium text-ink-tertiary">
                Installed
              </div>
              {installed.map(a => <Row key={a.id} agent={a} />)}
            </div>
          )}

          {missing.length > 0 && (
            <div role="group" aria-label="Not installed">
              <div className="flex items-center justify-between px-2.5 pb-1 pt-2.5 text-xs font-medium text-ink-tertiary">
                <span>Not installed</span>
                {refreshAgents && (
                  <button
                    type="button"
                    onClick={checkAgain}
                    disabled={checking}
                    className="rounded px-1.5 py-0.5 text-accent-ink hover:bg-canvas disabled:opacity-60"
                  >
                    {checking ? 'Checking…' : 'Check again'}
                  </button>
                )}
              </div>
              {missing.map(a => <Row key={a.id} agent={a} />)}
            </div>
          )}

          {agents && installed.length === 0 && missing.length === 0 && (
            <div className="px-2.5 py-3 text-sm text-ink-tertiary">No agents match “{query}”.</div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
