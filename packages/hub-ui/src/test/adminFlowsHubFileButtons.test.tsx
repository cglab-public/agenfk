/**
 * @vitest-environment jsdom
 *
 * Admin → Flows opts the shared editor into hub flow files: the Export and
 * Import buttons appear for the hub host (the standalone client, which passes
 * no `hubFlowFile`, shows neither — pinned in flow-editor's
 * hubFlowFileButtons.test.tsx), and the exported envelope names a real
 * identity as `exportedBy`, because an empty one would be rejected by the
 * module's own parser on the way back in.
 */
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdminFlows } from "../pages/AdminFlows";
import { api } from "../api";
import { ThemeProvider } from "../ThemeContext";

vi.mock("../api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const get = api.get as unknown as ReturnType<typeof vi.fn>;

const FLOW = {
  id: "f1",
  name: "TDD Flow",
  description: "org flow",
  source: "hub",
  version: 7,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  orgAvailable: true,
  definition: {
    name: "TDD Flow",
    description: "org flow",
    steps: [
      { id: "s0", name: "TODO", label: "To Do", order: 0, isAnchor: true },
      { id: "s1", name: "DISCOVERY", label: "Discovery", order: 1 },
      { id: "s2", name: "DONE", label: "Done", order: 2, isAnchor: true },
    ],
  },
};

const renderPage = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // In production RequireAuth resolves the session before any page renders,
  // so the shared ['me'] cache is already populated here — seed it the same
  // way instead of racing the first fetch against the export click.
  qc.setQueryData(['me'], { userId: "u1", orgId: "org-1", role: "admin", email: "admin@cg.test", name: "Admin" });
  return render(
    <QueryClientProvider client={qc}>
      <ThemeProvider><AdminFlows /></ThemeProvider>
    </QueryClientProvider>,
  );
};

// jsdom does not implement object URLs; capture what the export hands them.
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
let capturedBlob: Blob | undefined;

beforeEach(() => {
  capturedBlob = undefined;
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === "/v1/admin/flows") return { data: [FLOW] };
    if (url === "/v1/admin/flows/default") return { data: { id: "default", name: "Default Flow", steps: [] } };
    if (url === "/v1/admin/flow-assignments") return { data: [] };
    if (url === "/v1/admin/registry-config") {
      return { data: { repo: "cg/registry", branch: "main", isPublic: true, hasToken: false, copiedAt: null } };
    }
    if (url === "/v1/admin/registry/flows") return { data: [] };
    if (url === "/auth/me") {
      return { data: { userId: "u1", orgId: "org-1", role: "admin", email: "admin@cg.test", name: "Admin" } };
    }
    return { data: {} };
  });
  URL.createObjectURL = vi.fn((blob: Blob) => {
    capturedBlob = blob;
    return "blob:mock";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

const openEditor = async () => {
  renderPage();
  await waitFor(() => screen.getByTestId("admin-flows-new-btn"));
  fireEvent.click(screen.getByTestId("admin-flows-new-btn"));
  await waitFor(() => screen.getByTestId("flow-editor-modal"));
  await waitFor(() => screen.getByTestId("flow-item-f1"));
  fireEvent.click(screen.getByTestId("flow-item-f1"));
  await waitFor(() => screen.getByTestId("flow-footer"));
};

describe("Admin → Flows hub flow file buttons", () => {
  it("offers Export and Import to the hub host", async () => {
    await openEditor();
    expect(screen.getByTestId("export-flow-btn")).toBeTruthy();
    expect(screen.getByTestId("import-flow-btn")).toBeTruthy();
  });

  it("exports an envelope that names a real identity as exportedBy", async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId("export-flow-btn"));
    expect(capturedBlob).toBeInstanceOf(Blob);
    const text = await (capturedBlob as Blob).text();
    const env: Record<string, unknown> = JSON.parse(text);
    expect(env.flowFileVersion).toBe(1);
    expect(env.flow).toMatchObject({ name: "TDD Flow" });
    // The module's parser rejects an empty exportedBy on the way back in, so
    // the host must wire a real identity — not a placeholder.
    expect(typeof env.exportedBy).toBe("string");
    expect((env.exportedBy as string).trim().length).toBeGreaterThan(0);
  });
});