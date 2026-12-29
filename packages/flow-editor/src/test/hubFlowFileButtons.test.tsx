/**
 * @vitest-environment jsdom
 *
 * The hub flow file buttons in the shared editor. Both are host-gated: they
 * render only when the host passes `hubFlowFile`, so the standalone agenfk
 * client — which has no hub to export from or import into — sees neither.
 *
 * Export (footer, per selected flow): writes the versioned envelope of a
 * hub-sourced flow to a downloaded .json file named after the flow. A flow
 * the hub does not manage has nothing to export, so the button is absent.
 *
 * Import (sidebar, host-level): reads a .json file back through the same
 * module the export wrote, and loads it as an UNSAVED draft — the clone
 * mechanism — whose Save persists a NEW flow (createFlow), never an update
 * of the flow that was selected before. A malformed file surfaces an error
 * and loads nothing.
 */
import { render, screen, fireEvent, waitFor, cleanup, configure } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FlowEditorModal } from "../FlowEditorModal";
import { stringifyHubFlowExport } from "../hubFlowFile";
import type { Flow, FlowClient, FlowStep, RegistryClient } from "../types";

const step = (name: string, order: number, extra: Partial<FlowStep> = {}): FlowStep => ({
  id: `id-${name}`,
  name,
  label: name,
  order,
  ...extra,
});

const HUB_FLOW: Flow = {
  id: "f1",
  name: "Supervised flow",
  description: "Local hub-backed flow.",
  version: "7",
  steps: [
    step("TODO", 1, { isAnchor: true, exitCriteria: "test passes" }),
    step("DONE", 2, { isAnchor: true, exitCriteria: "review complete" }),
  ],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  source: "hub",
  hubFlowId: "remote-1",
  hubVersion: 3,
};

const LOCAL_FLOW: Flow = {
  ...HUB_FLOW,
  id: "f2",
  name: "Local flow",
  source: "local",
  hubFlowId: undefined,
  hubVersion: undefined,
};

function mount(flows: Flow[], extra: Record<string, unknown> = {}, initialFlowId?: string) {
  const onClose = vi.fn();
  const createFlow = vi.fn(async (p: Partial<Flow>) => ({ ...HUB_FLOW, ...p, id: "created-1" }) as Flow);
  const updateFlow = vi.fn(async (id: string, p: Partial<Flow>) => ({ ...HUB_FLOW, ...p, id }) as Flow);
  const flowClient: FlowClient = {
    listFlows: async () => flows,
    getDefaultFlow: async () => ({ ...LOCAL_FLOW, id: "default", name: "Default" }),
    createFlow,
    updateFlow,
    deleteFlow: async () => {},
    setProjectFlow: async () => {},
  };
  const registryClient: RegistryClient = {
    browseRegistry: async () => [],
    installFromRegistry: async () => HUB_FLOW,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <FlowEditorModal
        isOpen
        onClose={onClose}
        projectId="p1"
        initialFlowId={initialFlowId}
        flowClient={flowClient}
        registryClient={registryClient}
        {...extra}
      />
    </QueryClientProvider>,
  );
  return { createFlow, updateFlow, onClose };
}

// jsdom does not implement object URLs; the download seam owns them, so each
// test installs its own capture and the afterEach restores the originals.
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let capturedBlob: Blob | undefined;
let capturedDownload: string | undefined;

beforeEach(() => {
  capturedBlob = undefined;
  capturedDownload = undefined;
  URL.createObjectURL = vi.fn((blob: Blob) => {
    capturedBlob = blob;
    return "blob:mock";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    capturedDownload = this.download;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

// Same rationale as flowEditorContract.test.tsx: CI runners are slow and the
// editor debounces its contract ask; a real hang still fails at 5s.
configure({ asyncUtilTimeout: 5000 });

/** Choose a file for the hidden import input the way a browser would. */
function selectFile(input: HTMLElement, file: File) {
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
}

const jsonFile = (name: string, text: string) =>
  new File([text], name, { type: "application/json" });

/** The footer renders on an empty panel too — wait until the flow list has
 * resolved and the panel actually holds the selected flow before asserting. */
const panelLoaded = async (name: string) => {
  await screen.findByTestId("flow-footer");
  await waitFor(() =>
    expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe(name),
  );
};

const HOST = { hubFlowFile: { exportedBy: "org-1" } };

describe("hub flow file buttons — gating", () => {
  it("a host without hubFlowFile shows neither button", async () => {
    mount([HUB_FLOW], {}, "f1");
    await screen.findByTestId("flow-footer");
    expect(screen.queryByTestId("export-flow-btn")).toBeNull();
    expect(screen.queryByTestId("import-flow-btn")).toBeNull();
  });

  it("Export appears only for a flow the hub manages; Import is host-level", async () => {
    mount([HUB_FLOW, LOCAL_FLOW], HOST, "f2");
    await panelLoaded("Local flow");
    // A local flow has no hub-sourced definition to export.
    expect(screen.queryByTestId("export-flow-btn")).toBeNull();
    // Import creates a draft; it does not depend on what is selected.
    expect(screen.getByTestId("import-flow-btn")).toBeTruthy();

    fireEvent.click(await screen.findByTestId("flow-item-f1"));
    await waitFor(() => expect(screen.getByTestId("export-flow-btn")).toBeTruthy());
  });
});

describe("hub flow file buttons — icons", () => {
  it("Export and Import use different icons (Download vs Upload)", async () => {
    mount([HUB_FLOW], HOST, "f1");
    await panelLoaded("Supervised flow");
    const exportSvg = screen.getByTestId("export-flow-btn").querySelector("svg")!;
    const importSvg = screen.getByTestId("import-flow-btn").querySelector("svg")!;
    expect(exportSvg.outerHTML).not.toBe(importSvg.outerHTML);
    // Upload's arrowhead points up (m17 8-5-5-5 5), Download's down (m7 10 5 5 5-5).
    expect(importSvg.innerHTML).toContain("m17 8-5-5-5 5");
    expect(exportSvg.innerHTML).toContain("m7 10 5 5 5-5");
  });
});

describe("hub flow file buttons — export", () => {
  it("downloads the versioned envelope of the selected hub flow", async () => {
    mount([HUB_FLOW], HOST, "f1");
    await panelLoaded("Supervised flow");

    fireEvent.click(screen.getByTestId("export-flow-btn"));

    expect(capturedBlob).toBeInstanceOf(Blob);
    const text = await (capturedBlob as Blob).text();
    const env: Record<string, unknown> = JSON.parse(text);
    expect(env.flowFileVersion).toBe(1);
    expect(env.exportedBy).toBe("org-1");
    expect(env.exportedAt).toEqual(expect.any(String));
    const flow = env.flow as Record<string, unknown>;
    expect(flow.name).toBe("Supervised flow");
    expect(flow.steps).toHaveLength(2);
    // Server fields never travel in the file.
    expect(flow.id).toBeUndefined();
    expect(flow.version).toBeUndefined();
    expect(flow.source).toBeUndefined();
    expect(flow.hubFlowId).toBeUndefined();
    expect(capturedDownload).toBe("supervised-flow.json");
  });
});

describe("hub flow file buttons — import", () => {
  it("opens a .json file picker", async () => {
    mount([HUB_FLOW], HOST);
    const input = screen.getByTestId("hub-flow-import-input");
    expect(input.getAttribute("accept")).toContain(".json");
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(screen.getByTestId("import-flow-btn"));
    expect(clickSpy).toHaveBeenCalled();
  });

  it("loads a valid file as an unsaved draft that Save persists as a NEW flow", async () => {
    const { createFlow, updateFlow } = mount([HUB_FLOW], HOST, "f1");
    await screen.findByTestId("flow-footer");

    selectFile(
      screen.getByTestId("hub-flow-import-input"),
      jsonFile("supervised-flow.json", stringifyHubFlowExport(HUB_FLOW, "org-1")),
    );

    await waitFor(() =>
      expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe("Supervised flow"),
    );
    expect(await screen.findAllByTestId(/^step-row-/)).toHaveLength(2);

    fireEvent.click(screen.getByTestId("save-flow-btn"));
    await waitFor(() => expect(createFlow).toHaveBeenCalled());
    // A draft has no server row: saving creates one, it never updates f1.
    expect(updateFlow).not.toHaveBeenCalled();
    const payload = createFlow.mock.calls[0][0] as Partial<Flow>;
    expect(payload.name).toBe("Supervised flow");
    expect(payload.steps?.map((s) => s.name)).toEqual(["TODO", "DONE"]);
    // The file's step ids never travel into the new flow.
    expect(payload.steps?.every((s) => s.id !== "id-TODO" && s.id !== "id-DONE")).toBe(true);
  });

  it("surfaces a malformed file as an error and loads no draft", async () => {
    const { createFlow } = mount([HUB_FLOW], HOST);
    selectFile(
      screen.getByTestId("hub-flow-import-input"),
      jsonFile(
        "bad.json",
        JSON.stringify({ flowFileVersion: 3, exportedAt: "x", exportedBy: "y", flow: { name: "x", steps: [] } }),
      ),
    );
    await screen.findByTestId("hub-flow-import-error");
    // No initial selection and no draft: the panel is still the empty state.
    expect(screen.queryByTestId("flow-name-input")).toBeNull();
    expect(createFlow).not.toHaveBeenCalled();
  });

  it("rejects a file that is not .json", async () => {
    mount([HUB_FLOW], HOST);
    selectFile(screen.getByTestId("hub-flow-import-input"), new File(["{}"], "notes.txt", { type: "text/plain" }));
    const error = await screen.findByTestId("hub-flow-import-error");
    expect(error.textContent).toMatch(/\.json/i);
  });

  it("round-trips: the file Export writes is the draft Import loads", async () => {
    const { createFlow } = mount([HUB_FLOW], HOST, "f1");
    await panelLoaded("Supervised flow");

    fireEvent.click(screen.getByTestId("export-flow-btn"));
    const exported = await (capturedBlob as Blob).text();

    selectFile(screen.getByTestId("hub-flow-import-input"), jsonFile("supervised-flow.json", exported));
    await waitFor(() =>
      expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe("Supervised flow"),
    );
    fireEvent.click(screen.getByTestId("save-flow-btn"));
    await waitFor(() => expect(createFlow).toHaveBeenCalled());
    const payload = createFlow.mock.calls[0][0] as Partial<Flow>;
    expect(payload.steps?.map((s) => s.name)).toEqual(["TODO", "DONE"]);
  });

  it("preserves step contract fields (autoCommit/requireCommit/isSpecial/disabledChecks) on import", async () => {
    // The hub flow carries step contract fields; the import path must not drop
    // them. (A previous decode step silently dropped autoCommit/requireCommit and
    // never carried isSpecial/disabledChecks.)
    const flow = {
      ...HUB_FLOW,
      steps: [
        step("TODO", 1, { isAnchor: true, autoCommit: true, requireCommit: true, isSpecial: false, disabledChecks: ["review-record"] }),
        step("DONE", 2, { isAnchor: true }),
      ],
    };
    const { createFlow } = mount([flow], HOST, flow.id);
    await panelLoaded("Supervised flow");

    selectFile(
      screen.getByTestId("hub-flow-import-input"),
      jsonFile("contract.json", stringifyHubFlowExport(flow, "org-1")),
    );
    await waitFor(() =>
      expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe("Supervised flow"),
    );
    fireEvent.click(screen.getByTestId("save-flow-btn"));
    await waitFor(() => expect(createFlow).toHaveBeenCalled());
    const payload = createFlow.mock.calls[0][0] as Partial<Flow>;
    const todo = payload.steps?.find((s) => s.name === "TODO");
    expect(todo?.autoCommit).toBe(true);
    expect(todo?.requireCommit).toBe(true);
    expect(todo?.isSpecial).toBe(false);
    expect(todo?.disabledChecks).toEqual(["review-record"]);
  });

  it("refreshes the panel when a second file replaces the first draft", async () => {
    // Importing a second file over a first (unsaved) draft must show the new
    // file, not keep the first draft on screen. (A previous version kept the
    // first draft because the panel was keyed on a stable '__clone__' and the
    // draft had no id to re-run its init effect.)
    const flowA = { ...HUB_FLOW, name: "Flow A" };
    const flowB = { ...HUB_FLOW, name: "Flow B" };
    mount([HUB_FLOW], HOST);
    selectFile(
      screen.getByTestId("hub-flow-import-input"),
      jsonFile("a.json", stringifyHubFlowExport(flowA, "org-1")),
    );
    await waitFor(() =>
      expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe("Flow A"),
    );
    selectFile(
      screen.getByTestId("hub-flow-import-input"),
      jsonFile("b.json", stringifyHubFlowExport(flowB, "org-1")),
    );
    await waitFor(() =>
      expect((screen.getByTestId("flow-name-input") as HTMLInputElement).value).toBe("Flow B"),
    );
  });
});