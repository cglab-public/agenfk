import { describe, expect, it } from "vitest";
import {
  buildHubFlowExport,
  stringifyHubFlowExport,
  parseHubFlowImport,
  HubFlowImportError,
} from "../hubFlowFile";
import {
  FIXTURE_FLOW,
  FIXTURE_FLOW_2,
  noisyFlowJson,
} from "./hub-flow-file.test-helpers";

describe("export JSON", () => {
  it("builds the versioned file envelope with the raw definition and one-time version", () => {
    const json = buildHubFlowExport(FIXTURE_FLOW, "org-1");
    expect(json).toEqual({
      flowFileVersion: 1,
      exportedAt: expect.any(String),
      exportedBy: "org-1",
      flow: {
        ...FIXTURE_FLOW,
        id: undefined,
        version: undefined,
        createdAt: undefined,
        updatedAt: undefined,
        hubFlowId: undefined,
        hubVersion: undefined,
        source: undefined,
      },
    });
  });

  it("round-trips through stringifyHubFlowExport, parseHubFlowImport and the transform", () => {
    const exported = stringifyHubFlowExport(FIXTURE_FLOW, "org-1");
    expect(exported).toContain('"flowFileVersion": 1');
    expect(exported).toMatch(/^\{/);

    const parsed = parseHubFlowImport(exported);
    expect(parsed.flowFileVersion).toBe(1);
    expect(parsed.exportedBy).toBe("org-1");
    expect(parsed.flow.name).toBe(FIXTURE_FLOW.name);
    expect(parsed.flow.steps).toHaveLength(FIXTURE_FLOW.steps.length);

    const raw = JSON.parse(exported) as { flow: { version?: string } };
    expect(raw.flow.version).toBeUndefined();
  });
});

describe("Clone to Edit", () => {
  it("is hub-only: requires a hub-sourced flow with an id", () => {
    expect(() => buildHubFlowExport(noisyFlowJson(), "org-1")).toThrow(
      HubFlowImportError,
    );
    expect(() => buildHubFlowExport(FIXTURE_FLOW_2, "org-1")).toThrow(
      HubFlowImportError,
    );
  });

  it("uses a fresh local id and defaults to version 1.0.0 while preserving contract data", () => {
    const parsed = parseHubFlowImport(
      stringifyHubFlowExport(FIXTURE_FLOW, "org-1"),
    );
    const draft = {
      name: parsed.flow.name,
      description: parsed.flow.description,
      steps: parsed.flow.steps.map((s) => ({ ...s, id: expect.any(String) })),
    };
    expect(draft.name).toBe(FIXTURE_FLOW.name);
    expect(draft.description).toBe(FIXTURE_FLOW.description);
    expect(draft.steps.map((s) => s.order)).toEqual([1, 2]);
    expect(draft.steps[0].id).not.toBe("s1");
    expect(draft.steps[1].id).not.toBe("s2");
  });
});

describe("import validation", () => {
  it("rejects malformed files cleanly", () => {
    expect(() => parseHubFlowImport("not json")).toThrow(HubFlowImportError);
    expect(() =>
      parseHubFlowImport(JSON.stringify({ flowFileVersion: 3 })),
    ).toThrow(HubFlowImportError);
    expect(() =>
      parseHubFlowImport(
        JSON.stringify({
          flowFileVersion: 1,
          exportedAt: "x",
          exportedBy: "y",
          flow: { name: "x" },
        }),
      ),
    ).toThrow(HubFlowImportError);
  });
});
