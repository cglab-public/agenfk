import type { Flow, FlowStep } from "@agenfk/core";
// GH-453: the helper comes from its own file, never the `@agenfk/core` barrel.
// This package is bundled into the board and the hub UI, and the barrel takes
// Node-only modules with it (verifyCapture.ts's string_decoder throws in a
// browser, leaving the board blank). registryFlow.ts imports nothing.
import { stepContractFields } from "../../core/src/registryFlow";

export const HUB_FLOW_FILE_VERSION = 1 as const;
// A file is rejected only when it does not end in .json (case-insensitive);
// any character is allowed in the stem so browser duplicate names ("flow (1).json")
// and uppercase extensions ("FLOW.JSON") are accepted. Slashes/backslashes are
// excluded so a path can never ride in through the name.
const HUB_FLOW_FILE_NAME_REGEX = /^[^/\\]*\.json$/i;

export class HubFlowImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubFlowImportError";
  }
}

function isHubManagedSource(source: unknown): source is "hub" {
  return source === "hub";
}

/**
 * What export reads from a flow row: the definition fields that travel in the
 * file, plus the two identity fields that gate it. Deliberately structural —
 * hosts hand it their own row shapes (the hub admin's editor carries string
 * timestamps and a wider source union than core's Flow), and none of the
 * differing fields travel in the envelope anyway.
 */
export interface HubFlowExportSource {
  id?: string;
  name: string;
  description?: string;
  /** The row's steps as its host types them; the envelope carries them as-is. */
  steps: unknown;
  verifyAt?: Flow["verifyAt"];
  verifyAtScope?: Flow["verifyAtScope"];
  source?: string;
}

export interface HubFlowExportPayload {
  flowFileVersion: typeof HUB_FLOW_FILE_VERSION;
  exportedAt: string;
  exportedBy: string;
  flow: {
    name: string;
    description: string;
    steps: FlowStep[];
    verifyAt?: Flow["verifyAt"];
    verifyAtScope?: Flow["verifyAtScope"];
  };
}

export interface HubFlowImportPayload {
  flowFileVersion: typeof HUB_FLOW_FILE_VERSION;
  exportedAt: string;
  exportedBy: string;
  flow: Flow;
}

export function buildHubFlowExport(
  flow: HubFlowExportSource,
  exportedBy: string,
): HubFlowExportPayload {
  if (!isHubManagedSource(flow.source) || !flow.id?.trim()) {
    throw new HubFlowImportError(
      "Only hub-sourced flows can be exported to a file.",
    );
  }

  return {
    flowFileVersion: HUB_FLOW_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    exportedBy,
    flow: {
      name: flow.name,
      description: flow.description ?? "",
      steps: Array.isArray(flow.steps) ? flow.steps : [],
      verifyAt: flow.verifyAt,
      verifyAtScope: flow.verifyAtScope,
    },
  };
}

export function stringifyHubFlowExport(flow: HubFlowExportSource, exportedBy: string): string {
  return JSON.stringify(buildHubFlowExport(flow, exportedBy), null, 2);
}

function decodeFlowStep(rawStep: unknown, index: number): FlowStep {
  if (!rawStep || typeof rawStep !== "object") {
    throw new HubFlowImportError(
      `Hub flow file step ${index + 1} must be an object.`,
    );
  }
  const step = rawStep as Record<string, unknown>;
  const name =
    typeof step.name === "string" && step.name.trim()
      ? step.name
      : `Step ${index + 1}`;
  const label =
    typeof step.label === "string" && step.label.trim() ? step.label : name;
  const order =
    typeof step.order === "number" && Number.isFinite(step.order)
      ? step.order
      : index + 1;
  const exitCriteria =
    typeof step.exitCriteria === "string" ? step.exitCriteria : undefined;
  const color = typeof step.color === "string" ? step.color : undefined;
  const icon = typeof step.icon === "string" ? step.icon : undefined;
  const isAnchor = step.isAnchor === true;
  const isSpecial = step.isSpecial === true;
  const autoCommit = step.autoCommit === true ? true : step.autoCommit === false ? false : undefined;
  const requireCommit = step.requireCommit === true ? true : step.requireCommit === false ? false : undefined;
  const disabledChecks = Array.isArray(step.disabledChecks)
    ? (step.disabledChecks as string[])
    : undefined;

  return {
    id: String(step.id ?? ""),
    name,
    label,
    order,
    exitCriteria,
    color,
    icon,
    isAnchor,
    isSpecial,
    ...(autoCommit !== undefined ? { autoCommit } : {}),
    ...(requireCommit !== undefined ? { requireCommit } : {}),
    ...(disabledChecks !== undefined ? { disabledChecks } : {}),
    ...(stepContractFields({
      isAnchor,
      exitCriteria,
      color,
      icon,
      ...(step.role ? { role: step.role as FlowStep["role"] } : {}),
      ...(Array.isArray(step.checks)
        ? { checks: step.checks as FlowStep["checks"] }
        : {}),
    }) as Partial<
      Pick<FlowStep, "role" | "checks" | "autoCommit" | "requireCommit">
    >),
  };
}

function decodeFlow(value: unknown): Flow {
  if (!value || typeof value !== "object") {
    throw new HubFlowImportError(
      "Hub flow file is missing its flow definition.",
    );
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new HubFlowImportError("Hub flow file is missing a flow name.");
  }
  if (!Array.isArray(raw.steps)) {
    throw new HubFlowImportError(
      "Hub flow file is missing the flow steps array.",
    );
  }

  const steps = raw.steps.map((rawStep, index) =>
    decodeFlowStep(rawStep, index),
  );

  return {
    id: `hub-flow-file-${Date.now()}`,
    name: raw.name,
    description: typeof raw.description === "string" ? raw.description : "",
    steps,
    verifyAt: raw.verifyAt === "parent" ? "parent" : "leaf",
    verifyAtScope: raw.verifyAtScope === "project" ? "project" : "worktree",
    version: "1.0.0",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export function parseHubFlowImport(fileText: string): HubFlowImportPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText);
  } catch {
    throw new HubFlowImportError("Hub flow file is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new HubFlowImportError("Hub flow file must be a JSON object.");
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.flowFileVersion !== HUB_FLOW_FILE_VERSION) {
    throw new HubFlowImportError(
      `Unsupported hub flow file version: ${String(envelope.flowFileVersion)}`,
    );
  }
  if (typeof envelope.exportedAt !== "string" || !envelope.exportedAt.trim()) {
    throw new HubFlowImportError("Hub flow file is missing exportedAt.");
  }
  if (typeof envelope.exportedBy !== "string" || !envelope.exportedBy.trim()) {
    throw new HubFlowImportError("Hub flow file is missing exportedBy.");
  }

  return {
    flowFileVersion: HUB_FLOW_FILE_VERSION,
    exportedAt: envelope.exportedAt,
    exportedBy: envelope.exportedBy,
    flow: decodeFlow(envelope.flow),
  };
}

export function parseHubFlowImportFile(
  fileName: string,
  fileText: string,
): HubFlowImportPayload {
  if (!HUB_FLOW_FILE_NAME_REGEX.test(fileName.trim())) {
    throw new HubFlowImportError("Hub flow file must be a .json file.");
  }
  return parseHubFlowImport(fileText);
}

export function hubFlowFileToDraft(
  parsed: HubFlowImportPayload,
  newId: () => string,
): Omit<Flow, "id" | "createdAt" | "updatedAt"> & { id?: undefined } {
  return {
    name: parsed.flow.name,
    description: parsed.flow.description,
    steps: parsed.flow.steps.map((s) => ({
      ...s,
      id: newId(),
    })),
    verifyAt: parsed.flow.verifyAt,
    verifyAtScope: parsed.flow.verifyAtScope,
  };
}

/** A file-system-safe export file name derived from the flow's name. */
export function hubFlowExportFileName(flowName: string): string {
  const slug = flowName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "flow"}.json`;
}

export function downloadHubFlowFile(exported: string, fileName: string): void {
  if (!HUB_FLOW_FILE_NAME_REGEX.test(fileName.trim())) {
    throw new HubFlowImportError("Hub flow file must be a .json file.");
  }
  if (!exported.trim()) {
    throw new HubFlowImportError("Hub flow export is empty.");
  }
  const blob = new Blob([exported], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}
