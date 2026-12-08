/**
 * @vitest-environment jsdom
 *
 * The file-level seam of hub flow export: `downloadHubFlowFile` turns a
 * serialised export into a real browser download (Blob + object URL + anchor
 * click), and `hubFlowExportFileName` names the file after the flow. The
 * editor's Export button (hubFlowFileButtons.test.tsx) drives these through
 * the modal; this file pins the module behaviour itself.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  downloadHubFlowFile,
  hubFlowExportFileName,
  HubFlowImportError,
} from "../hubFlowFile";

let capturedBlob: Blob | undefined;
let capturedAnchor: HTMLAnchorElement | undefined;
let clickCount = 0;

// jsdom does not implement object URLs; the download seam owns them, so the
// test installs its own and restores the originals afterwards.
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  capturedBlob = undefined;
  capturedAnchor = undefined;
  clickCount = 0;
  URL.createObjectURL = vi.fn((blob: Blob) => {
    capturedBlob = blob;
    return "blob:mock";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clickCount += 1;
    capturedAnchor = this;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

describe("hubFlowExportFileName", () => {
  it("slugifies the flow name into a .json file name", () => {
    expect(hubFlowExportFileName("Supervised flow")).toBe("supervised-flow.json");
    expect(hubFlowExportFileName("Build & Test!!")).toBe("build-test.json");
  });

  it("falls back to a stable name when the slug would be empty", () => {
    expect(hubFlowExportFileName("")).toBe("flow.json");
    expect(hubFlowExportFileName("!!!")).toBe("flow.json");
  });
});

describe("downloadHubFlowFile", () => {
  it("downloads the export as a JSON blob named after the file", async () => {
    downloadHubFlowFile('{"flowFileVersion":1}', "supervised-flow.json");

    expect(clickCount).toBe(1);
    // The anchor must carry the name AND the object URL, or the click saves
    // nothing in a real browser.
    expect(capturedAnchor?.download).toBe("supervised-flow.json");
    expect(capturedAnchor?.href).toBe("blob:mock");
    expect(capturedBlob).toBeInstanceOf(Blob);
    expect((capturedBlob as Blob).type).toBe("application/json");
    await expect(capturedBlob!.text()).resolves.toBe('{"flowFileVersion":1}');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock");
  });

  it("refuses a file name that is not .json and downloads nothing", () => {
    expect(() => downloadHubFlowFile('{"a":1}', "notes.txt")).toThrow(
      HubFlowImportError,
    );
    expect(clickCount).toBe(0);
    expect(capturedBlob).toBeUndefined();
  });

  it("refuses an empty export", () => {
    expect(() => downloadHubFlowFile("   ", "flow.json")).toThrow(
      HubFlowImportError,
    );
    expect(clickCount).toBe(0);
    expect(capturedBlob).toBeUndefined();
  });

  // A browser names a duplicate download "flow (1).json" — the name check must
  // accept it (and an uppercase ".JSON"), rejecting only names that are not a
  // .json file at all. The old whitelist rejected "( )", "#", "@", ",".
  it("accepts browser duplicate-download and uppercase .JSON names", () => {
    for (const name of ["flow (1).json", "FLOW.JSON", "flow#2.json", "flow@v2.json", "flow,backup.json"]) {
      expect(() => downloadHubFlowFile('{"flowFileVersion":1}', name)).not.toThrow();
    }
    expect(clickCount).toBe(5);
  });
});