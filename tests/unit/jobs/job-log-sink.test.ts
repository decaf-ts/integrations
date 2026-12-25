import { jest } from "@jest/globals";
import {
  JobRegistry,
  createCommandSpec,
  type JobLogSink,
  type JobOutcome,
  type JobSpec,
} from "../../../src/jobs";
import { runWithTaskLogContext } from "@decaf-ts/core/tasks";
import { type Logger } from "@decaf-ts/logging";
import { delay } from "./job-helpers";

class FakeLogger implements Logger {
  root: string[] = ["jobs-fake"];
  benchmark = jest.fn();
  action = jest.fn();
  fatal = jest.fn();
  critical = jest.fn();
  silly = jest.fn();
  trace = jest.fn();
  verbose = jest.fn();
  info = jest.fn();
  error = jest.fn();
  debug = jest.fn();
  warn = jest.fn();
  setConfig = jest.fn();
  for(..._args: any[]): this {
    return this;
  }
  clear(): this {
    return this;
  }
}

type Chunk = { channel: "stdout" | "stderr" | "log"; text: string };

const chunkSpec = (
  chunks: Chunk[],
  options: {
    kind?: string;
    label?: string;
    logSink?: JobLogSink;
    status?: "completed" | "failed";
    trailingDone?: Promise<void>;
  } = {}
): JobSpec => ({
  kind: options.kind ?? "test",
  label: options.label ?? "chunked",
  logSink: options.logSink,
  run(job) {
    const appendAll = (async () => {
      await Promise.resolve();
      for (const chunk of chunks) {
        job.append(chunk.text, { channel: chunk.channel });
      }
    })();
    const done: Promise<JobOutcome> = Promise.all([
      appendAll,
      options.trailingDone ?? Promise.resolve(),
    ]).then(() => ({ status: options.status ?? "completed" }));
    return {
      cancel() {
        // already settled or externally driven
      },
      done,
    };
  },
});

const lineMessages = (mock: jest.Mock, metaKey: string) =>
  mock.mock.calls.map((call) => [call[0], (call[1] ?? {})[metaKey]]);

describe("JobRegistry task log sink", () => {
  it("mirrors stdout/stderr lines, batches partial chunks, strips CR, skips blanks, and preserves raw output", async () => {
    const logger = new FakeLogger();
    const sink: JobLogSink = { logger };
    const registry = new JobRegistry();
    const events: any[] = [];
    const unsubscribe = registry.events.subscribe({ owners: "all" }, (evt) =>
      events.push(evt)
    );
    try {
      const chunks: Chunk[] = [
        { channel: "stdout", text: "first line\nsecond line\n\n" },
        { channel: "stdout", text: "partial-" },
        { channel: "stderr", text: "err one\r\nerr two\r\n" },
        { channel: "stdout", text: "tail" },
      ];
      const view = registry.create(
        chunkSpec(chunks, {
          logSink: sink,
          kind: "bridge",
          label: "Bridge Job",
        })
      );
      const settled = await registry.wait(view.id, 2000);
      expect(settled.status).toBe("completed");

      const infoCalls = lineMessages(logger.info as jest.Mock, "channel");
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(infoCalls.map(([msg]) => msg)).toEqual([
        "first line",
        "second line",
        "partial-tail",
      ]);
      const errorCalls = lineMessages(logger.error as jest.Mock, "channel");
      expect(errorCalls.map(([msg]) => msg)).toEqual(["err one", "err two"]);

      for (const call of [...(logger.info as jest.Mock).mock.calls, ...(logger.error as jest.Mock).mock.calls]) {
        expect(call[1]).toEqual({
          channel: expect.stringMatching(/^(stdout|stderr)$/),
          jobId: view.id,
          kind: "bridge",
          label: "Bridge Job",
        });
      }
      expect(
        (logger.info as jest.Mock).mock.calls.every(
          (call) => call[1].channel === "stdout"
        )
      ).toBe(true);
      expect(
        (logger.error as jest.Mock).mock.calls.every(
          (call) => call[1].channel === "stderr"
        )
      ).toBe(true);

      const rawOutput = registry
        .read(view.id)
        .chunks.map((chunk) => chunk.text)
        .join("");
      expect(rawOutput).toBe(
        "first line\nsecond line\n\npartial-err one\r\nerr two\r\ntail"
      );
      const outputEvents = events.filter(
        (evt) => evt.type === "output" && evt.id === view.id
      );
      expect(
        outputEvents.map((evt) => evt.chunk?.text ?? "").join("")
      ).toBe(rawOutput);
      expect(
        events.filter((evt) => evt.type === "settled" && evt.job.id === view.id)
      ).toHaveLength(1);
    } finally {
      unsubscribe();
      await registry.dispose();
    }
  });

  it("awaits the sink flush before settling and reports completed status only after flush", async () => {
    const logger = new FakeLogger();
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    const flush = jest.fn(() => flushGate);
    const sink: JobLogSink = { logger, flush };
    const registry = new JobRegistry();
    try {
      const view = registry.create(
        chunkSpec(
          [
            { channel: "stdout", text: "line before settle\n" },
            { channel: "stdout", text: "tail without newline" },
          ],
          { logSink: sink, label: "Flush Job" }
        )
      );
      let resolved = false;
      const waiter = registry.wait(view.id, 3000).then((settled) => {
        resolved = true;
        return settled;
      });
      await delay(50);
      expect(resolved).toBe(false);
      expect(flush).toHaveBeenCalled();
      expect((logger.info as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
        "line before settle",
        "tail without newline",
      ]);

      releaseFlush();
      const settled = await waiter;
      expect(settled.status).toBe("completed");
      expect(resolved).toBe(true);
    } finally {
      await registry.dispose();
    }
  });

  it("uses JobRegistryOptions.logSink object/resolver and lets spec.logSink win", async () => {
    const objectSinkLogger = new FakeLogger();
    const specSinkLogger = new FakeLogger();
    const resolverSinkLogger = new FakeLogger();
    const resolver = jest.fn((spec: JobSpec) =>
      spec.kind === "resolved"
        ? { logger: resolverSinkLogger, flush: jest.fn() }
        : undefined
    );

    const objectRegistry = new JobRegistry({
      logSink: { logger: objectSinkLogger, flush: jest.fn() },
    });
    try {
      const specSink = { logger: specSinkLogger };
      const jobWithSpec = objectRegistry.create(
        chunkSpec([{ channel: "stdout", text: "spec-line\n" }], {
          logSink: specSink,
        })
      );
      const jobWithOption = objectRegistry.create(
        chunkSpec([{ channel: "stdout", text: "option-line\n" }])
      );
      await registryWaitAll(objectRegistry, [jobWithSpec.id, jobWithOption.id]);
      expect(
        (specSinkLogger.info as jest.Mock).mock.calls.map((c) => c[0])
      ).toEqual(["spec-line"]);
      expect(
        (objectSinkLogger.info as jest.Mock).mock.calls.map((c) => c[0])
      ).toEqual(["option-line"]);
    } finally {
      await objectRegistry.dispose();
    }

    const resolverRegistry = new JobRegistry({ logSink: resolver });
    try {
      const resolvedJob = resolverRegistry.create(
        chunkSpec([{ channel: "stdout", text: "resolved-line\n" }], {
          kind: "resolved",
        })
      );
      const plainJob = resolverRegistry.create(
        chunkSpec([{ channel: "stdout", text: "plain-line\n" }], {
          kind: "plain",
        })
      );
      await registryWaitAll(resolverRegistry, [resolvedJob.id, plainJob.id]);
      expect(
        (resolverSinkLogger.info as jest.Mock).mock.calls.map((c) => c[0])
      ).toEqual(["resolved-line"]);
      expect(resolver).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "resolved" })
      );
    } finally {
      await resolverRegistry.dispose();
    }
  });

  it("falls back to the ambient task log context, with explicit sinks taking precedence", async () => {
    const ambientLogger = new FakeLogger();
    const ambientFlush = jest.fn();
    const explicitLogger = new FakeLogger();
    const registry = new JobRegistry();
    const guardedRegistry = new JobRegistry({
      logSink: { logger: explicitLogger, flush: jest.fn() },
    });
    try {
      const view = await runWithTaskLogContext(
        { logger: ambientLogger as unknown as Logger, flush: ambientFlush },
        () =>
          registry.create(
            chunkSpec(
              [
                { channel: "stdout", text: "ambient-out\n" },
                { channel: "stderr", text: "ambient-err\n" },
              ],
              { kind: "ambient", label: "Ambient Job" }
            )
          )
      );
      const settled = await registry.wait(view.id, 2000);
      expect(settled.status).toBe("completed");
      expect((ambientLogger.info as jest.Mock).mock.calls).toEqual([
        [
          "ambient-out",
          {
            channel: "stdout",
            jobId: view.id,
            kind: "ambient",
            label: "Ambient Job",
          },
        ],
      ]);
      expect((ambientLogger.error as jest.Mock).mock.calls).toEqual([
        [
          "ambient-err",
          {
            channel: "stderr",
            jobId: view.id,
            kind: "ambient",
            label: "Ambient Job",
          },
        ],
      ]);
      expect(ambientFlush).toHaveBeenCalled();

      const guardedView = await runWithTaskLogContext(
        { logger: ambientLogger as unknown as Logger, flush: ambientFlush },
        () =>
          guardedRegistry.create(
            chunkSpec([{ channel: "stdout", text: "explicit-wins\n" }], {
              kind: "ambient",
            })
          )
      );
      await guardedRegistry.wait(guardedView.id, 2000);
      expect(
        (explicitLogger.info as jest.Mock).mock.calls.map((c) => c[0])
      ).toEqual(["explicit-wins"]);
      expect(
        (ambientLogger.info as jest.Mock).mock.calls.map((c) => c[0])
      ).not.toContain("explicit-wins");
    } finally {
      await registry.dispose();
      await guardedRegistry.dispose();
    }
  });

  it("leaves outside-task behavior unchanged when no sink exists", async () => {
    const registry = new JobRegistry();
    try {
      const view = registry.create(
        chunkSpec([
          { channel: "stdout", text: "raw-one\n" },
          { channel: "stderr", text: "raw-two\n" },
        ])
      );
      const settled = await registry.wait(view.id, 2000);
      expect(settled.status).toBe("completed");
      expect(
        registry.read(view.id).chunks.map((c) => c.text).join("")
      ).toBe("raw-one\nraw-two\n");
    } finally {
      await registry.dispose();
    }
  });

  it("propagates spec.logSink through createCommandSpec", async () => {
    const logger = new FakeLogger();
    const spec = createCommandSpec({
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write('cmd-out\\n'); process.stderr.write('cmd-err\\n')",
      ],
      label: "echo command",
      kind: "bash",
      logSink: { logger },
    });
    expect(spec.logSink?.logger).toBe(logger);
    const registry = new JobRegistry();
    try {
      const view = registry.create(spec);
      const settled = await registry.wait(view.id, 5000);
      expect(settled.status).toBe("completed");
      expect((logger.info as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
        "cmd-out",
      ]);
      expect((logger.error as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
        "cmd-err",
      ]);
      expect(logger.info.mock.calls[0][1]).toMatchObject({
        channel: "stdout",
        jobId: view.id,
        kind: "bash",
        label: "echo command",
      });
    } finally {
      await registry.dispose();
    }
  });

});

async function registryWaitAll(registry: JobRegistry, ids: string[]) {
  for (const id of ids) {
    await registry.wait(id, 2000);
  }
}

