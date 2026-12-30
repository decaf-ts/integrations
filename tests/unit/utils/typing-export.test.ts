/**
 * @module integrations/tests/unit/utils/typing-export
 * @summary SAA-3032 §C regression: the package root must re-export the real
 * `./utils` declaration so TypeScript can see `execWithLogging`.
 *
 * `src/index.ts` exports `* from "./utils"`. A sibling `src/utils/` directory
 * used to make the declaration builder resolve that specifier to a
 * non-existent `./utils/index.d.cts` barrel, so runtime consumers worked while
 * TypeScript could not see `execWithLogging`. The timeout helper now lives at
 * `src/timeout.ts`, leaving `./utils` unambiguously mapped to `src/utils.ts`.
 *
 * The source visibility check is a type-only import (erased at runtime, so it
 * does not trigger model-library registration). The declaration assertions read
 * the built `lib/types` output; the package's `test` script runs
 * `npm run build` first, so these files exist in CI.
 */
import type * as IntegrationsRoot from "../../../src";
import * as fs from "fs";
import * as path from "path";

type ExecWithLoggingExport = typeof IntegrationsRoot.execWithLogging;

const typesRoot = path.resolve(process.cwd(), "lib/types");

describe("integrations ./utils typing export", () => {
  it("makes execWithLogging visible on the source entry to TypeScript", () => {
    // Compile-time assertion: this fails to compile if the root no longer
    // re-exports the utils module.
    type IsFunction = ExecWithLoggingExport extends (...args: any[]) => any
      ? true
      : false;
    const visible: IsFunction = true;
    expect(visible).toBe(true);
  });

  it("emits the root d.cts re-export against the real ./utils declaration", () => {
    const indexDts = path.join(typesRoot, "index.d.cts");
    expect(fs.existsSync(indexDts)).toBe(true);
    const content = fs.readFileSync(indexDts, "utf8");
    expect(content).toMatch(
      /export \* from "\.\/utils(?:\.d\.cts|\.cjs)"/
    );
    expect(content).not.toContain("./utils/index.d.cts");
    expect(content).not.toContain("./utils/index.cjs");
  });

  it("declares execWithLogging in the ./utils declaration file", () => {
    const utilsDts = path.join(typesRoot, "utils.d.cts");
    expect(fs.existsSync(utilsDts)).toBe(true);
    const content = fs.readFileSync(utilsDts, "utf8");
    expect(content).toMatch(/export declare function execWithLogging/);
  });
});
