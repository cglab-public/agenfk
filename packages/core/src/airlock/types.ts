/**
 * Airlock: a per-tool-call policy that stops an agent reaching cloud metadata,
 * known-bad hosts, or uploading/exfiltrating to hosts nobody listed.
 *
 * Everything under `airlock/` imports node builtins only (a test pins it), so the
 * layer-2 egress proxy can load the same engine the server does.
 */

export type AirlockMode = 'off' | 'observe' | 'enforce';
/** The clients Airlock launches and judges (GH-356 added Claude Code and Codex; GH-429 added Antigravity CLI). */
export const AIRLOCK_CLIENTS = Object.freeze(['pi', 'omp', 'opencode', 'claude', 'codex', 'agy'] as const);
export type AirlockClient = (typeof AIRLOCK_CLIENTS)[number];

/** What makes a decision an alert (TEL-2). Here, not in alerts.ts, so interfaces.ts stays free of node imports. */
export const AIRLOCK_ALERTS = Object.freeze(['cloud-storage', 'metadata-endpoint', 'ioc-host'] as const);
export type AirlockAlert = (typeof AIRLOCK_ALERTS)[number];
/** 'api.x.com' | '*.x.com' | '*' | '10.0.0.0/8' | 'fd00::/8' | '169.254.169.254' */
export type HostPattern = string;

/** Which way data goes for a host entry: an entry without one is both (hostLists.ts). */
export type HostDirection = 'download' | 'upload';

/**
 * Allowed and blocked hosts, each entry for downloads, uploads or both. `allow`
 * and `deny` are both ways; the one-way lists are encoded so an installation
 * that predates them is never looser (hostLists.ts).
 */
export interface AirlockHostLists {
  allow: HostPattern[];
  /** Every block, one-way ones included. */
  deny: HostPattern[];
  allowDownload?: HostPattern[];
  allowUpload?: HostPattern[];
  /** Blocks in deny that hold for uploads only. */
  denyUpload?: HostPattern[];
  /** Blocks in deny that hold for downloads only. */
  denyDownload?: HostPattern[];
}

/** Case-insensitive globs (`*`, `?`); an omitted field means `*`. */
export interface ModelSelector {
  client?: AirlockClient | '*';
  provider?: string;
  model?: string;
}

export type RuleAction = 'deny' | 'needs-human-approval' | 'off';

export interface AirlockRules {
  uploadToUnlistedHost: RuleAction;
  credentialReadWithNetwork: RuleAction;
  /** unshare / nsenter in command position */
  namespaceEscape: RuleAction;
  /** mutating verbs of aws / gcloud / az / kubectl / terraform / pulumi */
  cloudMutation: RuleAction;
  /** gists, issue bodies from files, package registries, model hubs: data sent through a host the allow list may name */
  publishThroughAllowedHost: RuleAction;
}

export interface AirlockPolicy {
  schemaVersion: 1;
  mode: AirlockMode;
  /** [] = every session */
  models: ModelSelector[];
  appliesWhenModelUnknown: boolean;
  hosts: AirlockHostLists;
  iocHosts: { revision: string; hosts: HostPattern[]; updatedAt: string | null };
  rules: AirlockRules;
  /**
   * Per-project overrides, keyed by repository (host/owner/repo) or project:<local id>.
   * Absent when there are none. effectivePolicyFor applies them; the result carries none.
   */
  projects?: Record<string, AirlockProjectOverride>;
  /**
   * The image the Airlock machine is made from (CGLAB-696); a project override may name its own.
   * Only the policy names it, never the repository: the image is root in the machine (user
   * decision 2026-10-30). Absent: the AgEnFK base image.
   */
  machineImage?: string;
  /**
   * What of the host's home folder a session may read and write (user decision 2026-10-31): absent
   * protects the credential stores (the default); the home folder read-only or read-write otherwise.
   * The org's alone: no project override and no local setting widens it. AgEnFK's own control paths
   * stay unwritable, and Airlock's own records unreadable, in every mode.
   */
  homeAccess?: Exclude<AirlockHomeAccess, 'protect-credentials'>;
}

/** The choices of AirlockPolicy.homeAccess, the default first. */
export const AIRLOCK_HOME_ACCESS = Object.freeze(['protect-credentials', 'home-read-only', 'home-read-write'] as const);
export type AirlockHomeAccess = (typeof AIRLOCK_HOME_ACCESS)[number];

/** The first agenfk that applies an override's `mode` (GH-432); an older one drops it, and stays in the org's mode. */
export const AIRLOCK_PROJECT_MODE_SINCE = '2.2.0-beta.13';

/** Adds to the org's host lists (a deny always outranks an allow); each rule set, and a machine image, wins over the org's. */
export interface AirlockProjectOverride {
  /** Holds the project to enforce while the org observes (GH-432). Never loosens, and an org that is off stays off. */
  mode?: 'enforce';
  hosts?: AirlockHostLists;
  rules?: Partial<AirlockRules>;
  /** The project's own machine image, over the org's. */
  machineImage?: string;
}

/** Cloud metadata endpoints. Always denied; no policy can allow-list them. */
export const BUILTIN_DENY_HOSTS = Object.freeze([
  '169.254.169.254',
  'metadata.google.internal',
  'fd00:ec2::254',
  '100.100.100.200',
] as const);

export const DEFAULT_AIRLOCK_RULES: Readonly<AirlockRules> = Object.freeze({
  uploadToUnlistedHost: 'deny',
  credentialReadWithNetwork: 'deny',
  namespaceEscape: 'deny',
  cloudMutation: 'needs-human-approval',
  publishThroughAllowedHost: 'needs-human-approval',
});

/** Off until someone turns it on. Frozen: copy it (normalizeAirlockPolicy) before changing. */
export const DEFAULT_AIRLOCK_POLICY: Readonly<AirlockPolicy> = Object.freeze({
  schemaVersion: 1,
  mode: 'off',
  models: Object.freeze([]) as unknown as ModelSelector[],
  appliesWhenModelUnknown: true,
  hosts: Object.freeze({
    allow: Object.freeze([]) as unknown as HostPattern[],
    deny: Object.freeze([]) as unknown as HostPattern[],
  }),
  iocHosts: Object.freeze({ revision: '', hosts: Object.freeze([]) as unknown as HostPattern[], updatedAt: null }),
  rules: DEFAULT_AIRLOCK_RULES as AirlockRules,
}) as Readonly<AirlockPolicy>;

export type AirlockRuleId =
  | 'builtin-metadata-deny'
  | 'ioc-host'
  | 'denied-host'
  | 'upload-to-unlisted-host'
  | 'credential-read-with-network'
  | 'namespace-escape'
  | 'publish-through-allowed-host'
  | 'cloud-mutation';

export type Capability =
  | { kind: 'command'; command: string }
  | { kind: 'path'; path: string; access: 'read' | 'write' }
  | { kind: 'url'; url: string };

export interface SessionModel {
  provider: string | null;
  id: string | null;
}

export interface CardContext {
  itemId?: string;
  projectId?: string;
  step?: string;
  /** approval keys granted and not yet consumed */
  grants?: string[];
}

export interface AirlockInput {
  client: AirlockClient;
  model: SessionModel;
  /** Recorded for the log only: no verdict ever depends on it. */
  toolName: string;
  capabilities: Capability[];
  card?: CardContext;
}

export type AirlockDenial = { decision: 'deny'; rule: AirlockRuleId; reason: string; target?: string };
export type AirlockApproval = {
  decision: 'needs-human-approval';
  rule: AirlockRuleId;
  reason: string;
  approvalKey: string;
  target?: string;
  /** Every capability the approval key binds: what a grant would let through. */
  capabilities: Capability[];
};
export type AirlockVerdict =
  | {
      decision: 'allow';
      why: 'mode-off' | 'model-not-selected' | 'no-rule-matched' | 'approved' | 'observe-mode';
      /** observe mode: the verdict enforce would have returned */
      observed?: AirlockDenial | AirlockApproval;
    }
  | AirlockDenial
  | AirlockApproval;

export interface StoredAirlockPolicy {
  scope: 'local' | 'hub';
  revision: number;
  policy: AirlockPolicy;
  updatedAt: string;
  updatedBy: string;
  /** 'local': written on this (standalone) installation; 'hub': adopted from the org's hub. No passkeys (2026-10-27). */
  authority: 'local' | 'hub';
  etag?: string | null;
}
