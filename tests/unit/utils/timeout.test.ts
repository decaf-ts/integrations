import "reflect-metadata";
import { BaseError } from "@decaf-ts/db-decorators";
import {
  ReportExpect,
  TestReporter,
  itReportsOnFailure,
  reportObjects,
  setReporter,
} from "@decaf-ts/for-testing";
import {
  MAX_TIMER_DELAY_MS,
  TimeoutReason,
  clampTimeout,
  deadline,
  timeoutOf,
} from "../../../src/utils/timeout";

function installReporter(suite: string): TestReporter {
  const reporter = new TestReporter(suite);
  setReporter(reporter);
  return reporter;
}

function newReport(): ReportExpect {
  return new ReportExpect();
}

async function submitReport(
  reporter: TestReporter,
  report: ReportExpect,
  response: Record<string, any> = { status: 200, data: {} }
): Promise<void> {
  const rendered = report.getReport();
  try {
    await reportObjects(reporter, report, response);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n${rendered}`, { cause: error });
  }
}

function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error: unknown) {
    return error;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function aborted(signal: AbortSignal, timeoutMs = 1000): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`signal did not abort within ${timeoutMs}ms`));
    }, timeoutMs);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

describe("integrations timeout primitive (clampTimeout/deadline/timeoutOf)", () => {
  const reporter = installReporter("unit-integrations-timeout");

  void itReportsOnFailure(
    "STEP 1 - MAX_TIMER_DELAY_MS is the 32-bit signed timer ceiling",
    async () => {
      const report = newReport();
      report.assertToBe(
        2_147_483_647,
        MAX_TIMER_DELAY_MS,
        "MAX_TIMER_DELAY_MS"
      );
      await submitReport(reporter, report, {
        status: 200,
        data: { MAX_TIMER_DELAY_MS },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 2 - clampTimeout uses the default when the request is omitted and caps larger requests at max",
    async () => {
      const report = newReport();
      report.assertToBe(
        500,
        clampTimeout(undefined, 500, 2000),
        "omitted request falls back to default"
      );
      report.assertToBe(
        1000,
        clampTimeout(1000, 500, 2000),
        "request below max preserved"
      );
      report.assertToBe(
        2000,
        clampTimeout(9000, 500, 2000),
        "larger request capped at max"
      );
      report.assertToBe(
        1500,
        clampTimeout(undefined, 5000, 1500),
        "default above max is capped at max"
      );
      await submitReport(reporter, report, {
        status: 200,
        data: {
          omitted: clampTimeout(undefined, 500, 2000),
          capped: clampTimeout(9000, 500, 2000),
        },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 3 - clampTimeout rejects non-positive and non-finite values with a decaf BaseError",
    async () => {
      const report = newReport();
      const cases: Array<[string, () => number]> = [
        ["zero", () => clampTimeout(0, 500, 2000)],
        ["negative", () => clampTimeout(-25, 500, 2000)],
        ["NaN", () => clampTimeout(Number.NaN, 500, 2000)],
        ["Infinity", () => clampTimeout(Number.POSITIVE_INFINITY, 500, 2000)],
        ["invalid default", () => clampTimeout(undefined, 0, 2000)],
        ["invalid max", () => clampTimeout(500, 500, -1)],
      ];
      const observed = cases.map(([label, run]) => {
        const error = captureThrow(run);
        return {
          label,
          isBaseError: error instanceof BaseError,
          namesConfiguration:
            error instanceof Error && error.message.includes(
              "TimeoutConfigurationError"
            ),
        };
      });
      for (const entry of observed) {
        report.assertToBe(
          true,
          entry.isBaseError,
          `${entry.label} throws BaseError`
        );
        report.assertToBe(
          true,
          entry.namesConfiguration,
          `${entry.label} names TimeoutConfigurationError`
        );
      }
      await submitReport(reporter, report, {
        status: 200,
        data: { observed },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 4 - deadline fires a scoped TimeoutReason carrying the code and timeout",
    async () => {
      const report = newReport();
      const armed = deadline(undefined, 25, "UNIT_DEADLINE");
      try {
        await aborted(armed.signal);
        const reason = armed.signal.reason;
        report.assertToBe(
          true,
          reason instanceof TimeoutReason,
          "reason is a TimeoutReason"
        );
        report.assertToBe(
          "UNIT_DEADLINE",
          (reason as TimeoutReason).code,
          "reason code"
        );
        report.assertToBe(
          25,
          (reason as TimeoutReason).timeoutMs,
          "reason timeoutMs"
        );
        report.assertToBe(
          true,
          timeoutOf(armed.signal, "UNIT_DEADLINE") instanceof TimeoutReason,
          "timeoutOf matches the code"
        );
        report.assertToBe(
          undefined,
          timeoutOf(armed.signal, "OTHER"),
          "timeoutOf does not match a different code"
        );
      } finally {
        armed.dispose();
      }
      await submitReport(reporter, report, {
        status: 200,
        data: { aborted: armed.signal.aborted },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 5 - an upstream abort aborts the fused signal but is not a TimeoutReason",
    async () => {
      const report = newReport();
      const upstream = new AbortController();
      const armed = deadline(upstream.signal, 60_000, "UNIT_UPSTREAM");
      try {
        upstream.abort(new Error("upstream-cancelled"));
        await aborted(armed.signal);
        report.assertToBe(true, armed.signal.aborted, "fused signal aborted");
        report.assertToBe(
          undefined,
          timeoutOf(armed.signal, "UNIT_UPSTREAM"),
          "timeoutOf is undefined for an upstream abort"
        );
        report.assertToBe(
          false,
          armed.signal.reason instanceof TimeoutReason,
          "upstream reason is not a TimeoutReason"
        );
      } finally {
        armed.dispose();
      }
      await submitReport(reporter, report, {
        status: 200,
        data: { aborted: armed.signal.aborted },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 6 - dispose clears the timer so the deadline never fires",
    async () => {
      const report = newReport();
      const armed = deadline(undefined, 25, "UNIT_DISPOSE");
      armed.dispose();
      await sleep(75);
      report.assertToBe(
        false,
        armed.signal.aborted,
        "signal stays un-aborted after dispose"
      );
      report.assertToBe(
        undefined,
        timeoutOf(armed.signal, "UNIT_DISPOSE"),
        "timeoutOf is undefined after dispose"
      );
      await submitReport(reporter, report, {
        status: 200,
        data: { aborted: armed.signal.aborted },
      });
    }
  );

  void itReportsOnFailure(
    "STEP 7 - a non-positive timeout arms no timer",
    async () => {
      const report = newReport();
      const zero = deadline(undefined, 0, "UNIT_ZERO");
      const negative = deadline(undefined, -5, "UNIT_NEGATIVE");
      try {
        await sleep(50);
        report.assertToBe(false, zero.signal.aborted, "zero timeout not armed");
        report.assertToBe(
          false,
          negative.signal.aborted,
          "negative timeout not armed"
        );
        report.assertToBe(
          undefined,
          timeoutOf(zero.signal, "UNIT_ZERO"),
          "zero timeout exposes no TimeoutReason"
        );
      } finally {
        zero.dispose();
        negative.dispose();
      }
      await submitReport(reporter, report, {
        status: 200,
        data: { zeroAborted: zero.signal.aborted },
      });
    }
  );
});
