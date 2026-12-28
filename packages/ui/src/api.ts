import axios from 'axios';
import type { PricesData } from '@agenfk/flow-editor';
import { AgEnFKItem, ItemType, Status, Flow, RegistryFlow, ActiveRunOutput, VerifyRunEntry, TokenEvent, NoCardUsage, ItemUsage } from './types'; // We need to copy types or import from core if possible, but symlinking in Vite monorepo can be tricky without proper setup.
import { API_URL } from './apiUrl';
import type { AirlockHostListsDto } from './airlockHostText';

/** CGLAB-609: the server's flow-adherence verdict for a card or project. */
export interface FlowAdherence {
  judged: number;
  compliant: number;
  score: number | null;
  unresolved: number;
  unstamped: number;
}

/** One check's verdict on a verify (CGLAB-380), as the server records it. */
export interface StepCheckResult {
  id: string;
  step: string;
  source: 'universal' | 'role' | 'flow';
  severity: 'block' | 'warn';
  params: Record<string, string>;
  outcome: 'pass' | 'fail' | 'unavailable' | 'n/a' | 'deferred';
  detail: string;
  blocking: boolean;
  overridden?: GateOverride;
}
export interface GateOverride { id: string; by: string; at: string; reason: string }
/** The human gates of a card's current step (CGLAB-382). */
export interface StepGates {
  step: string;
  approvalRequired: boolean;
  /** The step's human-approval check asks for acts signed with a passkey (CGLAB-383). */
  passkeyRequired?: boolean;
  approvals: Array<{ id?: string; by: string; at: string; note?: string; authority?: string; from?: string }>;
  overrides: Record<string, GateOverride>;
  lastChecks: { step: string; at: string; blocked: boolean; results: StepCheckResult[] } | null;
}
/** One entry of a card's check history (4a428bb0): a verify's checks, an approval, or an override. */
export type CheckHistoryEntry =
  | { kind: 'verify'; step: string; at: string; blocked: boolean; results: Array<{ id: string; outcome: StepCheckResult['outcome']; blocking: boolean; severity: 'block' | 'warn'; detail: string; overridden?: boolean }> }
  | { kind: 'approval'; step: string; at: string; by: string; authority?: string; note?: string }
  | { kind: 'override'; step: string; at: string; by: string; authority?: string; check: string; reason: string };
// For MVP, we'll duplicate the types interface or use `any`.
// Better: configure vite to aliase @agenfk/core to the local package.

/**
 * The settings payload, declared once.
 *
 * Written out here rather than inline on each method because this epic has
 * repeatedly produced a value in one place and consumed it in another with the
 * shape restated by hand — and the restatements drifted every time.
 */
/**
 * A terminal to put back.
 *
 * `agentSessionId` absent means the tab can be reopened but the conversation
 * cannot be resumed — true of codex, which cannot be told its own id. Absent
 * has to read as "fresh start", never as a missing record.
 */
export interface TerminalSessionDto {
  id: string;
  itemId: string;
  projectId?: string;
  agentId: string;
  agentSessionId?: string;
  /** Whether the session lives inside tmux. Identity — see BUG 63fcf702. */
  persist?: boolean;
  /** What it was created with. Baked into the tmux session name. */
  autoApprove?: boolean;
  /** The card's title, so a restored tab has a name and not a uuid. */
  itemTitle?: string;
  openedAt: string;
}

/** Where a notification sound may play. Mirrors core's `SoundTiming`. */
export type SoundTimingDto = 'always' | 'unfocused';

/**
 * The installation's settings, as the wire sees them.
 *
 * A COPY of core's `AppSettings`, and it has to be one: `@agenfk/core` compiles
 * to CommonJS, and the browser bundle cannot import it. A named import fails
 * the BUILD (rollup cannot trace a name through `export *` of a CJS module)
 * while vitest, which aliases the package to source, stays green. A namespace
 * import passes the build and ships a bundle that throws `ReferenceError:
 * exports is not defined` on load: a black window, with every test and the
 * build itself reporting success. So the browser cannot have core until core
 * emits ESM.
 *
 * A copy that DRIFTS is worse than either sharing or not, and the drift here
 * has a specific shape: a setting added to core and not to this type is one the
 * screen cannot write, refused at runtime by a route the caller cannot see. So
 * `appSettingsDto.test.ts` pins the two together — that test CAN import core,
 * because it runs where core resolves to source.
 */
export interface AppSettingsDto {
  tmuxByDefault: boolean;
  attentionAlerts: boolean;
  attentionSound: boolean;
  soundTiming: SoundTimingDto;
  osNotifications: boolean;
  /** Projects pinned to the top of the sidebar, in pin order (server-side, SQLite). */
  pinnedProjects: string[];
  /** Keep the board on the chosen project instead of following project_switched. */
  boardPinned: boolean;
  /** f8d0a752: suite runs the server runs at once, across every project; 0 is automatic (half the CPUs). */
  maxConcurrentSuiteRuns: number;
}

/** 7b640e64: what the machine makes of maxConcurrentSuiteRuns. */
export interface SettingsRuntimeDto { cpus: number; automaticSuiteRuns: number; suiteRunLimit: number }

/** GH-294: the Airlock policy as the board edits it (mirrors @agenfk/core's AirlockPolicy). */
export type AirlockModeDto = 'off' | 'observe' | 'enforce';
export type AirlockRuleActionDto = 'deny' | 'needs-human-approval' | 'off';
/** The clients Airlock launches and judges (core's AIRLOCK_CLIENTS). */
export type AirlockClientDto = 'pi' | 'omp' | 'opencode' | 'claude' | 'codex' | 'agy';
export interface AirlockModelSelectorDto { client?: AirlockClientDto | '*'; provider?: string; model?: string }
export interface AirlockPolicyDto {
  schemaVersion: 1;
  mode: AirlockModeDto;
  models: AirlockModelSelectorDto[];
  appliesWhenModelUnknown: boolean;
  hosts: AirlockHostListsDto;
  iocHosts: { revision: string; hosts: string[]; updatedAt: string | null };
  rules: { uploadToUnlistedHost: AirlockRuleActionDto; credentialReadWithNetwork: AirlockRuleActionDto; namespaceEscape: AirlockRuleActionDto; cloudMutation: AirlockRuleActionDto; publishThroughAllowedHost: AirlockRuleActionDto };
  /** Per-project overrides (PO-1), keyed by repository or project:<id>; absent when there are none. */
  projects?: Record<string, AirlockProjectOverrideDto>;
  /** The image Airlock machines are made from (CGLAB-696); absent: the AgEnFK base image. */
  machineImage?: string;
  /** The home folder a session may read or write (story 525cd331); absent: credentials protected. */
  homeAccess?: 'home-read-only' | 'home-read-write';
}
/** Adds to the policy's host lists; each rule it sets wins over the policy's. */
export interface AirlockProjectOverrideDto {
  /** Holds the project to enforce while the policy observes (GH-432). */
  mode?: 'enforce';
  hosts?: AirlockHostListsDto;
  rules?: Partial<AirlockPolicyDto['rules']>;
  /** The project's own machine image, over the policy's. */
  machineImage?: string;
}
/** GET /airlock/policy. `hubManaged`: the hub owns the policy and a local write is refused. */
export interface AirlockPolicyViewDto {
  effective: AirlockPolicyDto;
  source: 'hub' | 'local';
  revision: number;
  hubManaged: boolean;
}
export interface AirlockApprovalCapabilityDto { kind: 'command' | 'path' | 'url'; value: string; access?: 'read' | 'write'; complete?: boolean; concealed?: boolean }
export interface AirlockApprovalDto {
  key: string;
  rule: string;
  summary: string;
  /** Every capability a grant would let through, redacted. */
  capabilities?: AirlockApprovalCapabilityDto[];
  /** The request's generation: an answer names the one it answers. */
  generation: number;
  projectId: string | null;
  itemId: string | null;
  sessionId: string | null;
  requestedAt: string;
  grantedAt: string | null;
  grantedBy: string | null;
  expiresAt: string | null;
  consumedAt: string | null;
  deniedAt?: string | null;
  deniedBy?: string | null;
  status: 'pending' | 'granted' | 'consumed' | 'expired' | 'denied';
}
export interface AirlockDecisionDto {
  id?: number;
  ts: string;
  client: string;
  model: string | null;
  tool: string;
  capabilityKind: string | null;
  target: string | null;
  decision: 'allow' | 'deny' | 'needs-human-approval';
  rule: string | null;
  mode: AirlockModeDto;
  itemId?: string | null;
  /** TEL-1: a tool call judged by evaluate, or the sandbox proxy. Absent reads as 'tool'. */
  source?: 'tool' | 'proxy';
  /** TEL-2: the alert this decision is, if any. */
  alert?: AirlockAlertDto;
}
export type AirlockAlertDto = 'cloud-storage' | 'metadata-endpoint' | 'ioc-host';
/** TEL-2: GET /airlock/decisions filters; an omitted one is not sent. */
export interface AirlockDecisionFilterDto { itemId?: string; client?: AirlockClientDto; source?: 'tool' | 'proxy'; alert?: AirlockAlertDto | 'any' }

export const api = {
  listProjects: async () => {
    try {
      const { data } = await axios.get(`${API_URL}/projects`);
      return data;
    } catch (e) {
      console.error("API Error listing projects:", e);
      throw e;
    }
  },
  /**
   * Runs across every project (CGLAB-170).
   *
   * Distinct from listAgentRuns, which is per card. The Sessions rail asks
   * "what is running anywhere", and asking that per project from here would be
   * one request per project on every socket event.
   *
   * `projectId` narrows it SERVER-SIDE, which matters more than it looks:
   * the route caps the answer (25 by default, 200 max) and the cap is applied
   * after the sort but before any filtering the client does. Fetching the
   * newest 25 across every project and then keeping one project's rows can
   * return almost nothing for a project that is busy but not the busiest — so
   * a caller that shows ONE project must say so here rather than filter later.
   */
  listRuns: async (params: { status?: string; limit?: number; projectId?: string } = {}) => {
    try {
      const { data } = await axios.get(`${API_URL}/agent-runs`, { params });
      return data;
    } catch (e) {
      console.error('API Error listing runs:', e);
      return [];
    }
  },

  listAgentRuns: async (itemId: string) => {
    try {
      const { data } = await axios.get(`${API_URL}/items/${itemId}/agent-runs`);
      return data;
    } catch (e) {
      console.error('API Error listing agent runs for', itemId, e);
      throw e;
    }
  },
  listRunEvents: async (runId: string) => {
    try {
      const { data } = await axios.get(`${API_URL}/agent-runs/${runId}/events`);
      return data;
    } catch (e) {
      console.error('API Error listing run events for', runId, e);
      throw e;
    }
  },
  /**
   * Every item in a working step, across all projects, in ONE request.
   *
   * The server decides what "active" means, per project, against that
   * project's own flow — the same definition the gatekeeper uses. Filtering
   * client-side instead would mean a second copy of that rule, free to drift.
   */
  listActiveItems: async () => {
    try {
      const { data } = await axios.get(`${API_URL}/items`, { params: { active: 'true' } });
      return data;
    } catch (e) {
      console.error("API Error listing active items:", e);
      throw e;
    }
  },
  createProject: async (project: { name: string; description?: string }) => {
    try {
      const { data } = await axios.post(`${API_URL}/projects`, project);
      return data;
    } catch (e) {
      console.error("API Error creating project:", e);
      throw e;
    }
  },
  deleteProject: async (id: string) => {
    try {
      await axios.delete(`${API_URL}/projects/${id}`);
    } catch (e) {
      console.error('API Error deleting project', id, e);
      throw e;
    }
  },
  listItems: async (params?: { type?: string; status?: string; parentId?: string; includeArchived?: boolean; projectId?: string }) => {
    try {
      const { data } = await axios.get(`${API_URL}/items`, { 
        params: {
          ...params,
          includeArchived: params?.includeArchived ? 'true' : undefined
        }
      });
      return data;
    } catch (e) {
      console.error("API Error listing items:", e);
      throw e;
    }
  },
  /** 3aea49f1: every verify running now, across projects. */
  getVerifyRuns: async (): Promise<VerifyRunEntry[]> => {
    const { data } = await axios.get(`${API_URL}/verify-runs`);
    return Array.isArray(data) ? data : [];
  },
  /** GH-389: turns ingested for a card, e.g. those of the step it is in now. */
  /** GH-394: a project's usage on no card over its last `days` local days, from this installation. */
  getNoCardUsage: async (projectId: string, days = 30): Promise<NoCardUsage> => {
    const { data } = await axios.get(`${API_URL}/usage/no-card`, { params: { projectId, days } });
    return data;
  },
  /** GH-397: the price table the local server prices turns with, for older usage it holds no price for. */
  getPriceTable: async (): Promise<PricesData | null> => {
    const { data } = await axios.get(`${API_URL}/usage/prices`);
    return data && Array.isArray(data.prices) && data.prices.length ? data : null;
  },
  getTokenEvents: async (params: { itemId: string; since?: string }): Promise<TokenEvent[]> => {
    const { data } = await axios.get(`${API_URL}/token-events`, { params });
    return Array.isArray(data) ? data : [];
  },
  /** GH-411: a card's usage so far with its sub-cards', closed or not. */
  getItemUsage: async (id: string): Promise<ItemUsage> => {
    const { data } = await axios.get(`${API_URL}/items/${id}/usage`);
    return data;
  },
  getItem: async (id: string) => {
    try {
      const { data } = await axios.get(`${API_URL}/items/${id}`);
      return data;
    } catch (e) {
      console.error('API Error getting item', id, e);
      throw e;
    }
  },
  /**
   * Read a proposed decomposition back, with its problems attached.
   *
   * WRITES NOTHING — that is the whole point of the route, and the reason the
   * screen can show a tree before anything exists. Creation is a separate act,
   * one `createItem` per accepted row.
   */
  /**
   * The contract for one objective, as text.
   *
   * Fetched rather than rendered here: the words live in core, and a second
   * copy in the browser bundle is the exact defect the core module exists to
   * end.
   */
  decompositionContract: async (objective: string): Promise<string> => {
    const { data } = await axios.get(`${API_URL}/decompositions/contract`, {
      params: { objective },
      responseType: 'text',
    });
    return String(data);
  },
  /**
   * A project's configuration with the origin of every value. Read only —
   * several of these fields are deliberately unreachable from a browser, and
   * the answer says which, with the command that changes them.
   */
  projectSettings: async (projectId: string) => {
    const { data } = await axios.get(`${API_URL}/projects/${projectId}/settings`);
    return data as { projectId: string;
      /*
       * What the repository's own `.agenfk/project.json` asked for and could
       * not have — a key that does nothing has to say so on screen, or
       * somebody spends an afternoon on it.
       */
      fileProblems?: string[];
      rows: Array<{
      key: string; label: string; description: string; value: string | null;
      /* `from-file` is the strongest: declared by the repository, identical
         for everyone who clones, and therefore not editable here. */
      origin: 'set-here' | 'inherited' | 'inferred' | 'cli-only' | 'main-only' | 'from-file';
      from: string; how?: string; warning?: string;
    }>;
      /* What the repository asks this machine to run, and whether a person here approved it (34ee6b8a). */
      fileCommands?: Array<{ key: string; command: string; hidden?: string[] }>;
    };
  },
  reviewProposal: async (proposal: unknown) => {
    try {
      const { data } = await axios.post(`${API_URL}/decompositions/review`, proposal);
      return data;
    } catch (e) {
      console.error("API Error reviewing a proposal:", e);
      throw e;
    }
  },
  createItem: async (item: Partial<AgEnFKItem>) => {
    try {
      const { data } = await axios.post(`${API_URL}/items`, item);
      return data;
    } catch (e) {
      console.error("API Error creating item:", e);
      throw e;
    }
  },
  /**
   * What a session's worktree has changed.
   *
   * Errors rather than answering "clean" when the worktree is missing or is
   * not a repository — the caller has to be able to tell those apart, because
   * a clean tree is the one thing a user opens this to check.
   */
  getGitStatus: async (itemId: string): Promise<{
    changed: number;
    staged: number;
    files: Array<{ path: string; staged: boolean; state: string; from?: string }>;
  }> => {
    try {
      const { data } = await axios.get(`${API_URL}/items/${itemId}/git-status`);
      return data;
    } catch (e) {
      console.error('API Error reading git status for', itemId, e);
      throw e;
    }
  },

  /**
   * Terminals to put back, and the conversations they held.
   *
   * The server filters out sessions whose card is gone or trashed, so what
   * comes back here is what can actually be opened.
   */
  /**
   * The unified diff of one file in the item's worktree (be411ffb).
   *
   * `staged` picks `git diff --cached`, so the panel's two tabs diff the half
   * they are showing rather than always the working tree.
   */
  getFileDiff: async (itemId: string, filePath: string, staged: boolean): Promise<{
    path: string; staged: boolean; diff: string;
  }> => {
    try {
      const { data } = await axios.get(`${API_URL}/items/${itemId}/diff`, {
        params: { path: filePath, staged },
      });
      return data;
    } catch (e) {
      console.error('API Error reading file diff for', filePath, e);
      throw e;
    }
  },

  listTerminalSessions: async (projectId?: string): Promise<TerminalSessionDto[]> => {
    try {
      const { data } = await axios.get(`${API_URL}/terminal-sessions`, {
        params: projectId ? { projectId } : undefined,
      });
      return data;
    } catch (e) {
      console.error('API Error reading terminal sessions:', e);
      throw e;
    }
  },
  recordTerminalSession: async (session: {
    itemId: string; projectId?: string; agentId: string; agentSessionId?: string;
    /*
     * Identity, not preference. Without these the restore cannot rebuild the
     * tmux session name, so it never finds the session that survived — see
     * BUG 63fcf702.
     */
    persist?: boolean; autoApprove?: boolean;
  }): Promise<TerminalSessionDto> => {
    try {
      const { data } = await axios.post(`${API_URL}/terminal-sessions`, session);
      return data;
    } catch (e) {
      console.error('API Error recording terminal session:', e);
      throw e;
    }
  },
  forgetTerminalSession: async (id: string): Promise<void> => {
    try {
      await axios.delete(`${API_URL}/terminal-sessions/${id}`);
    } catch (e) {
      console.error('API Error forgetting terminal session', id, e);
      throw e;
    }
  },

  /**
   * Installation-wide settings. Global, not per project.
   *
   * The read never fails into "unknown": the server answers a fresh install
   * with the documented defaults rather than a 404, so callers never have to
   * invent their own idea of what off means.
   */
  getSettings: async (): Promise<AppSettingsDto> => {
    try {
      const { data } = await axios.get(`${API_URL}/settings`);
      return data;
    } catch (e) {
      console.error('API Error reading settings:', e);
      throw e;
    }
  },
  /**
   * Patches: keys left out keep their stored value.
   *
   * Returns the whole settled state, so a caller never has to re-read to find
   * out what it now has.
   */
  updateSettings: async (patch: Partial<AppSettingsDto>): Promise<AppSettingsDto> => {
    try {
      const { data } = await axios.put(`${API_URL}/settings`, patch);
      return data;
    } catch (e) {
      console.error('API Error updating settings:', e);
      throw e;
    }
  },

  /** GH-294: the effective Airlock policy and who owns it. */
  getAirlockPolicy: async (): Promise<AirlockPolicyViewDto> => {
    const { data } = await axios.get(`${API_URL}/airlock/policy`);
    return data;
  },
  /** A local write, compare-and-swapped on the revision read; refused (409) while the hub owns the policy. */
  saveAirlockPolicy: async (body: { policy: AirlockPolicyDto; expectedRevision: number }): Promise<AirlockPolicyViewDto> => {
    const { data } = await axios.put(`${API_URL}/airlock/policy`, body, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  getAirlockApprovals: async (): Promise<{ pending: AirlockApprovalDto[]; recent: AirlockApprovalDto[]; denied?: AirlockApprovalDto[] }> => {
    const { data } = await axios.get(`${API_URL}/airlock/approvals`);
    return data;
  },
  /** A person's single-use, expiring grant: the board header marks it as theirs. */
  grantAirlockApproval: async (key: string, generation: number): Promise<{ approval: AirlockApprovalDto }> => {
    const { data } = await axios.post(`${API_URL}/airlock/approvals/${encodeURIComponent(key)}/grant`, { generation }, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  denyAirlockApproval: async (key: string, generation: number): Promise<{ approval: AirlockApprovalDto }> => {
    const { data } = await axios.post(`${API_URL}/airlock/approvals/${encodeURIComponent(key)}/deny`, { generation }, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  getAirlockDecisions: async (limit = 50, filter: AirlockDecisionFilterDto = {}): Promise<{ decisions: AirlockDecisionDto[] }> => {
    const params: Record<string, unknown> = { limit };
    for (const [k, v] of Object.entries(filter)) if (v) params[k] = v;
    const { data } = await axios.get(`${API_URL}/airlock/decisions`, { params });
    return data;
  },

  /** 7b640e64: the CPUs the server sees, what automatic comes to, and the suite-run limit in force. */
  getSettingsRuntime: async (): Promise<SettingsRuntimeDto> => {
    const { data } = await axios.get(`${API_URL}/settings/runtime`);
    return data;
  },

  updateItem: async (id: string, updates: Partial<AgEnFKItem>) => {
    try {
      // The board header: the server lets only the board move a card forward
      // outside verify, and records each such move on the card (CGLAB-377).
      const { data } = await axios.put(`${API_URL}/items/${id}`, updates, { headers: { 'x-agenfk-ui': '1' } });
      return data;
    } catch (e) {
      console.error('API Error updating item', id, e);
      throw e;
    }
  },
  /** What a draft flow's steps mean, as the server validates and enforces them (CGLAB-384). */
  getFlowContract: async (steps: unknown[]) => {
    const { data } = await axios.post(`${API_URL}/flows/contract`, { steps });
    return data;
  },
  /** The card's current step: go-ahead needed, approvals, overrides, last checks (CGLAB-382). */
  getGates: async (id: string): Promise<StepGates> => {
    const { data } = await axios.get(`${API_URL}/items/${id}/gates`);
    return data;
  },
  /** The verify running on the card and its latest output; null when none runs (9569b4d7). */
  getActiveRun: async (id: string): Promise<ActiveRunOutput | null> => {
    try {
      const { data } = await axios.get(`${API_URL}/items/${id}/active-run`);
      return data;
    } catch (e) {
      if (axios.isAxiosError(e) && e.response?.status === 404) return null;
      throw e;
    }
  },
  /** The card's history of checks, approvals and overrides, newest first (5ee2c3b1). */
  getCheckHistory: async (id: string): Promise<CheckHistoryEntry[]> => {
    const { data } = await axios.get(`${API_URL}/items/${id}/check-history`);
    return data;
  },
  /** CGLAB-609: the card's flow adherence, from versioned events only. */
  getFlowAdherence: async (id: string): Promise<FlowAdherence> => {
    const { data } = await axios.get(`${API_URL}/items/${id}/flow-adherence`);
    return data;
  },
  /** A person's go-ahead for the card's current step. The board header is what the server accepts. */
  approveStep: async (id: string, body: { step: string; note?: string; assertion?: unknown }) => {
    const { data } = await axios.post(`${API_URL}/items/${id}/approvals`, body, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  /** A person's pass of one blocked check, with the reason they wrote. */
  overrideCheck: async (id: string, body: { step: string; checkId: string; reason: string; assertion?: unknown }) => {
    const { data } = await axios.post(`${API_URL}/items/${id}/overrides`, body, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  /** Passkeys enrolled on this board (CGLAB-383). */
  getPasskeyStatus: async (): Promise<{ enrolled: boolean; credentials: Array<{ id: string; createdAt?: string | null }> }> => {
    const { data } = await axios.get(`${API_URL}/webauthn/status`);
    return data;
  },
  /** A single-use challenge bound to one act: a signature over it authorises that act only. */
  passkeyChallenge: async (act: Record<string, string>): Promise<{ challenge: string; allowCredentials: string[] }> => {
    const { data } = await axios.post(`${API_URL}/webauthn/challenge`, act, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  enrollPasskey: async (registration: unknown, assertion?: unknown) => {
    const { data } = await axios.post(`${API_URL}/webauthn/credentials`, { registration, ...(assertion ? { assertion } : {}) }, { headers: { 'x-agenfk-ui': '1' } });
    return data;
  },
  bulkUpdateItems: async (items: { id: string; updates: Partial<AgEnFKItem> }[]) => {
    try {
      const { data } = await axios.post(`${API_URL}/items/bulk`, { items }, { headers: { 'x-agenfk-ui': '1' } });
      return data;
    } catch (e) {
      console.error(`API Error bulk updating items:`, e);
      throw e;
    }
  },
  deleteItem: async (id: string) => {
    try {
      await axios.delete(`${API_URL}/items/${id}`);
    } catch (e) {
      console.error('API Error deleting item', id, e);
      throw e;
    }
  },
  moveItem: async (id: string, targetProjectId: string): Promise<{ item: AgEnFKItem; movedCount: number }> => {
    try {
      const { data } = await axios.post(`${API_URL}/items/${id}/move`, { targetProjectId });
      return data;
    } catch (e) {
      console.error('API Error moving item', id, 'to project', targetProjectId, e);
      throw e;
    }
  },
  trashArchivedItems: async (projectId: string) => {
    try {
      const { data } = await axios.post(`${API_URL}/items/trash-archived`, { projectId });
      return data;
    } catch (e) {
      console.error('API Error trashing archived items for project', projectId, e);
      throw e;
    }
  },
  getJiraStatus: async (): Promise<{ source?: 'hub' | 'local'; configured: boolean; connected: boolean; cloudId?: string; cloudUrl?: string; email?: string; message?: string; reason?: string }> => {
    const { data } = await axios.get(`${API_URL}/jira/status`);
    return data;
  },
  disconnectJira: async (): Promise<void> => {
    try {
      await axios.post(`${API_URL}/jira/disconnect`);
    } catch (e) {
      console.error('API Error disconnecting JIRA:', e);
      throw e;
    }
  },
  listJiraProjects: async (): Promise<{ id: string; key: string; name: string }[]> => {
    const { data } = await axios.get(`${API_URL}/jira/projects`);
    return data;
  },
  listJiraIssues: async (projectKey: string, params?: { summary?: string; statusCategory?: string }): Promise<{ id: string; key: string; summary: string; issueType: string; status: string; statusCategory?: string; priority?: string }[]> => {
    const { data } = await axios.get(`${API_URL}/jira/projects/${projectKey}/issues`, { params });
    return data;
  },
  importJiraIssues: async (projectId: string, items: { issueKey: string; type: string }[]): Promise<void> => {
    await axios.post(`${API_URL}/jira/import`, { projectId, items });
  },
  getGitHubStatus: async (projectId: string): Promise<{ configured: boolean; owner?: string; repo?: string; ghCliAuthenticated?: boolean }> => {
    try {
      const { data } = await axios.get(`${API_URL}/github/status`, { params: { projectId } });
      return data;
    } catch {
      return { configured: false };
    }
  },
  /**
   * Who this machine is signed in to GitHub as.
   *
   * Deliberately not `getGitHubStatus` with more fields: that one is
   * PROJECT-scoped and answers which repo a card maps to. An account belongs to
   * the installation, and conflating the two is how a settings screen reports
   * "not connected" because no project happens to have a repo configured.
   *
   * There is no second credential behind this. The server asks `gh`, which is
   * the same credential `agenfk github setup` already depends on.
   */
  getGitHubAccount: async (): Promise<
    | { connected: true; login: string; name: string | null; email: string | null; avatarUrl: string | null }
    | { connected: false; reason: 'gh_missing' | 'not_authenticated' | 'unreadable' }
  > => {
    try {
      // The same preflight-forcing header the write routes use. This one is a
      // GET, and a simple GET is not gated by CORS at all - the request is
      // issued and executed even when the response cannot be read - so without
      // it any page the user visits could drive an 8-second `gh` call in a loop
      // and read back an email address. (bug 968259c4.)
      const { data } = await axios.get(`${API_URL}/github/account`, {
        headers: { 'x-agenfk-ui': '1' },
      });
      return data;
    } catch {
      // A server that is not running is not an account that is signed out, but
      // it is indistinguishable from here, and 'unreadable' is the honest one
      // of the three: it makes the screen say "could not check" rather than
      // sending the user off to re-authenticate something that is fine.
      return { connected: false, reason: 'unreadable' };
    }
  },
  /**
   * Log the GitHub CLI out.
   *
   * The custom header forces a CORS preflight, which the API's localhost-origin
   * allowlist gates — without it any page open on the machine could log the
   * user out of `gh`. Same guard as `triggerUpdate`. (bug 968259c4.)
   */
  signOutGitHub: async (): Promise<{ signedOut: boolean; error?: string }> => {
    const { data } = await axios.post(`${API_URL}/github/signout`, undefined, {
      headers: { 'x-agenfk-ui': '1' },
    });
    return data;
  },
  listGitHubIssues: async (projectId: string, params?: { state?: string; search?: string }): Promise<{ number: number; title: string; state: string; labels: string[]; url: string }[]> => {
    const { data } = await axios.get(`${API_URL}/github/issues`, { params: { projectId, ...params } });
    return data;
  },
  importGitHubIssues: async (projectId: string, items: { issueNumber: number; type: string }[]): Promise<{ imported: { issueNumber: number; itemId: string }[]; errors: string[] }> => {
    const { data } = await axios.post(`${API_URL}/github/import`, { projectId, items });
    return data;
  },
  getVersion: async (): Promise<{ version: string }> => {
    const { data } = await axios.get(`${API_URL}/version`);
    return data;
  },
  getLatestRelease: async () => {
    const { data } = await axios.get(`${API_URL}/releases/latest`);
    return data;
  },
  /** Events the hub refused, kept in this machine's deadletter (#223): counts and a hint only. */
  getHubRefusals: async (): Promise<{ count: number; actionable: number; since: string | null; reasons: Record<string, number>; unparseable: number; hint: string | null }> => {
    const { data } = await axios.get(`${API_URL}/hub/refusals`);
    return data;
  },
  /** The INSTALLED version's own release notes - what What's New shows (4aac7076). */
  getCurrentRelease: async () => {
    const { data } = await axios.get(`${API_URL}/releases/current`);
    return data;
  },
  /**
   * The telemetry opt-in, read from the same place `agenfk config set
   * telemetry` writes it.
   *
   * Not stored in `/settings` with the other preferences, deliberately: the
   * CLI has always owned `~/.agenfk/config.json` and copying the flag into the
   * settings table would give one value two homes, so whichever the UI read,
   * the other would silently disagree.
   */
  getTelemetryConfig: async (): Promise<{ telemetryEnabled: boolean; installationId: string | null }> => {
    const { data } = await axios.get(`${API_URL}/api/telemetry/config`);
    return data;
  },
  /**
   * The read above is open; this write is not.
   *
   * Opting somebody IN to analytics is a privacy decision, and this API is
   * unauthenticated on loopback — so the same preflight-forcing header that
   * guards the update trigger guards this. (bug 968259c4.)
   */
  setTelemetryConfig: async (enabled: boolean): Promise<{ telemetryEnabled: boolean }> => {
    const { data } = await axios.put(
      `${API_URL}/api/telemetry/config`,
      { telemetryEnabled: enabled },
      { headers: { 'x-agenfk-ui': '1' } },
    );
    return data;
  },
  triggerUpdate: async (): Promise<{ jobId: string }> => {
    // The custom header forces a CORS preflight so the API's localhost-origin
    // allowlist gates this RCE-trigger route against malicious pages. (bug 968259c4.)
    const { data } = await axios.post(`${API_URL}/releases/update`, undefined, {
      headers: { 'x-agenfk-ui': '1' },
    });
    return data;
  },
  getUpdateStatus: async (jobId: string): Promise<{ status: 'running' | 'success' | 'error'; output: string; exitCode?: number }> => {
    const { data } = await axios.get(`${API_URL}/releases/update/${jobId}`);
    return data;
  },
  getReadme: async (): Promise<{ content: string }> => {
    const { data } = await axios.get(`${API_URL}/api/readme`);
    return data;
  },
  listFlows: async (): Promise<Flow[]> => {
    try {
      const { data } = await axios.get(`${API_URL}/flows`);
      return data;
    } catch (e) {
      console.error('API Error listing flows:', e);
      throw e;
    }
  },
  createFlow: async (flowData: Partial<Flow>): Promise<Flow> => {
    try {
      const { data } = await axios.post(`${API_URL}/flows`, flowData);
      return data;
    } catch (e) {
      console.error('API Error creating flow:', e);
      throw e;
    }
  },
  updateFlow: async (id: string, flowData: Partial<Flow>): Promise<Flow> => {
    try {
      const { data } = await axios.put(`${API_URL}/flows/${id}`, flowData);
      return data;
    } catch (e) {
      console.error('API Error updating flow', id, e);
      throw e;
    }
  },
  deleteFlow: async (id: string): Promise<void> => {
    try {
      await axios.delete(`${API_URL}/flows/${id}`);
    } catch (e) {
      console.error('API Error deleting flow', id, e);
      throw e;
    }
  },
  /**
   * The mutable half of a project.
   *
   * `autoWorktree` is on the server's allowlist because it is a boolean with
   * no execution semantics; `projectRoot` (a cwd) and `verifyCommand` (a shell
   * string this machine later runs) are deliberately NOT, and this client must
   * not pretend otherwise. See bug e60e20aa.
   */
  updateProject: async (
    id: string,
    updates: { name?: string; description?: string; autoWorktree?: boolean; verifyAtScope?: 'worktree' | 'project' | null; exclusiveSuite?: boolean },
  ): Promise<unknown> => {
    try {
      const { data } = await axios.put(`${API_URL}/projects/${id}`, updates);
      return data;
    } catch (e) {
      console.error('API Error updating project', id, e);
      throw e;
    }
  },

  setProjectFlow: async (projectId: string, flowId: string | null): Promise<void> => {
    try {
      await axios.post(`${API_URL}/projects/${projectId}/flow`, { flowId });
    } catch (e) {
      console.error('API Error setting flow for project', projectId, e);
      throw e;
    }
  },
  getProjectFlow: async (projectId: string): Promise<Flow> => {
    try {
      const { data } = await axios.get(`${API_URL}/projects/${projectId}/flow`);
      return data;
    } catch (e) {
      console.error('API Error getting flow for project', projectId, e);
      throw e;
    }
  },
  getOrgAvailableFlows: async (): Promise<{ flows: Flow[]; defaultFlowId: string | null; hubEnabled: boolean }> => {
    try {
      const { data } = await axios.get(`${API_URL}/flows/org-available`);
      return data;
    } catch (e) {
      console.error('API Error listing org-available flows:', e);
      throw e;
    }
  },
  selectOrgFlow: async (projectId: string, flowId: string | null): Promise<void> => {
    try {
      await axios.post(`${API_URL}/projects/${projectId}/flow/select-org`, { flowId });
    } catch (e) {
      console.error('API Error selecting org flow for project', projectId, e);
      throw e;
    }
  },
  getDefaultFlow: async (): Promise<Flow> => {
    try {
      const { data } = await axios.get(`${API_URL}/flows/default`);
      return data;
    } catch (e) {
      console.error('API Error getting default flow:', e);
      throw e;
    }
  },
  browseRegistry: async (): Promise<RegistryFlow[]> => {
    try {
      const { data } = await axios.get(`${API_URL}/registry/flows`);
      return data;
    } catch (e) {
      console.error('API Error browsing flow registry:', e);
      throw e;
    }
  },
  installFromRegistry: async (filename: string): Promise<Flow> => {
    try {
      const { data } = await axios.post(`${API_URL}/registry/flows/install`, { filename });
      return data;
    } catch (e) {
      console.error('API Error installing flow from registry:', filename, e);
      throw e;
    }
  },
  publishToRegistry: async (flowId: string): Promise<{ url: string; kind: 'pr' | 'existing' | 'direct'; note?: string; repo?: string; version?: string }> => {
    try {
      const { data } = await axios.post(`${API_URL}/registry/flows/publish`, { flowId });
      return data;
    } catch (e) {
      console.error('API Error publishing flow to registry:', flowId, e);
      throw e;
    }
  },
};
