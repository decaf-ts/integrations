import { pathToFileURL } from "node:url";
import {
  LspService,
  LspStdioProvider,
  isLspError,
  type LspError,
} from "../../../src/lsp";
import {
  createWorkspace,
  fixtureConfig,
  readReferenceRequests,
  type TempWorkspace,
} from "./fixtures/helpers";

describe("LspService navigation against a real stdio LSP fixture", () => {
  let workspace: TempWorkspace;
  let service: LspService;

  beforeEach(async () => {
    workspace = await createWorkspace();
    service = new LspService();
    service.registerProvider(new LspStdioProvider(fixtureConfig(workspace)));
  });

  afterEach(async () => {
    await service.dispose();
    await workspace.dispose();
  });

  it("resolves goToDefinition to the fixture's Location", async () => {
    const result = await service.query({
      operation: "goToDefinition",
      filePath: "subject.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: workspace.workspaceRoot,
    });

    expect(result.kind).toBe("locations");
    if (result.kind !== "locations") throw new Error("expected locations");
    expect(result.locations).toHaveLength(1);
    expect(result.locations[0].uri).toBe(
      pathToFileURL(workspace.subjectFile).href
    );
    expect(result.locations[0].range).toEqual({
      start: { line: 2, character: 4 },
      end: { line: 2, character: 11 },
    });
    expect(result.resolvedWorkspaceUri).toBe(
      pathToFileURL(workspace.canonicalRoot).href
    );
  });

  it("returns findReferences locations and requests includeDeclaration", async () => {
    const result = await service.query({
      operation: "findReferences",
      filePath: "subject.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: workspace.workspaceRoot,
    });

    expect(result.kind).toBe("locations");
    if (result.kind !== "locations") throw new Error("expected locations");
    expect(result.locations).toHaveLength(2);
    expect(result.locations.map((location) => location.range.start)).toEqual([
      { line: 2, character: 4 },
      { line: 5, character: 8 },
    ]);

    const requests = await readReferenceRequests(workspace);
    expect(requests).toHaveLength(1);
    expect(requests[0].context).toEqual({ includeDeclaration: true });
    expect(requests[0].position).toEqual({ line: 0, character: 0 });
  });

  it("normalizes hover contents", async () => {
    const result = await service.query({
      operation: "hover",
      filePath: "subject.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: workspace.workspaceRoot,
    });

    expect(result.kind).toBe("hover");
    if (result.kind !== "hover") throw new Error("expected hover");
    expect(result.hover).not.toBeNull();
    expect(result.hover?.contents).toContain("const subject = 42");
    expect(result.hover?.range).toEqual({
      start: { line: 0, character: 0 },
      end: { line: 0, character: 7 },
    });
  });

  it("rejects an unmatched extension with LSP_UNAVAILABLE", async () => {
    let failure: unknown;
    try {
      await service.query({
        operation: "goToDefinition",
        filePath: "subject.py",
        position: { line: 0, character: 0 },
        workspaceRoot: workspace.workspaceRoot,
      });
    } catch (error) {
      failure = error;
    }

    expect(isLspError(failure)).toBe(true);
    expect((failure as LspError).lspCode).toBe("LSP_UNAVAILABLE");
  });
});
