import { it } from "@decaf-ts/for-testing";
import { describe, expect, beforeAll, afterAll, jest } from "@jest/globals";
import { Adapter, Repository } from "@decaf-ts/core";
import {
  TaskBuilder,
  TaskContext,
  TaskEngine,
  TaskEventBus,
  TaskEventModel,
  TaskEventType,
  TaskHandler,
  TaskHandlerRegistry,
  TaskModel,
  TaskService,
  TaskStatus,
  task,
} from "@decaf-ts/core/tasks";
import { TaskEngineConfig } from "@decaf-ts/core/tasks/types";
import { RamAdapter } from "@decaf-ts/core/ram";
import { dateFromFormat } from "@decaf-ts/decorator-validation";
import { JobRegistry, createCommandSpec } from "../../../src/jobs";

jest.setTimeout(60000);

const parseTs = (value: any): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    for (const format of [
      "dd-MM-yyyy HH:mm:ss:S",
      "dd/MM/yyyy HH:mm:ss:S",
    ]) {
      const parsed = dateFromFormat(value, format).getTime();
      if (!Number.isNaN(parsed)) return parsed;
    }
    return new Date(value).getTime();
  }
  return new Date(value).getTime();
};

@task("integrations-job-log-task")
class JobLogTask extends TaskHandler<void, { status: string; jobId: string }> {
  async run(_input: void, _ctx: TaskContext) {
    const registry = new JobRegistry();
    try {
      const spec = createCommandSpec({
        argv: [
          process.execPath,
          "-e",
          "process.stdout.write('out-line-1\\nout-line-2\\n'); process.stderr.write('err-line-1\\n')",
        ],
        kind: "bash",
        label: "job-log-command",
      });
      const view = registry.create(spec);
      const settled = await registry.wait(view.id, 15000);
      return { status: settled.status, jobId: view.id };
    } finally {
      await registry.dispose();
    }
  }
}

expect(JobLogTask).toBeDefined();

describe("JobRegistry ambient task logging integration", () => {
  let alias: string;
  let adapter: RamAdapter;
  let taskService: TaskService<any>;
  let engine: TaskEngine<RamAdapter>;
  let taskRepo: ReturnType<typeof Repository.forModel>;

  beforeAll(async () => {
    alias = `ram-job-log-${Date.now()}-${Math.random()}`;
    adapter = new RamAdapter(undefined, alias);
    const config: TaskEngineConfig<RamAdapter> = {
      adapter,
      bus: new TaskEventBus(),
      registry: new TaskHandlerRegistry(),
      workerId: "job-log-worker",
      concurrency: 1,
      leaseMs: 2000,
      pollMsIdle: 10,
      pollMsBusy: 5,
      logTailMax: 1000,
      streamBufferSize: 50,
      maxLoggingBuffer: 500,
      loggingBufferTruncation: 200,
      gracefulShutdownMsTimeout: 2000,
    };
    taskService = new TaskService();
    await taskService.boot(config);
    engine = taskService.client as TaskEngine<RamAdapter>;
    await engine.start();
    taskRepo = Repository.forModel(TaskModel, alias);
  });

  afterAll(async () => {
    await taskService.shutdown();
    Adapter.unregister(alias);
    Adapter.unregister("ram");
  });

  it("routes command stdout/stderr lines into TaskModel.logTail and TaskEvent LOG payloads", async () => {
    const before = new Date();
    const taskModel = new TaskBuilder()
      .setClassification("integrations-job-log-task")
      .setInput({})
      .setMaxAttempts(1)
      .build();
    const { task: pushed, tracker } = await engine.push(taskModel, true);
    const output = await tracker.wait();
    const after = new Date();

    expect(output).toMatchObject({ status: "completed" });
    const finished = await taskRepo.read(pushed.id);
    expect(finished.status).toBe(TaskStatus.SUCCEEDED);
    const tail = finished.logTail ?? [];
    expect(tail.length).toBeGreaterThan(0);

    const byMsg = (msg: string) => tail.filter((e: any) => e.msg === msg);
    const stdout1 = byMsg("out-line-1");
    const stdout2 = byMsg("out-line-2");
    const stderr1 = byMsg("err-line-1");
    expect(stdout1).toHaveLength(1);
    expect(stdout2).toHaveLength(1);
    expect(stderr1).toHaveLength(1);
    expect(stdout1[0].level).toBe("info");
    expect(stderr1[0].level).toBe("error");
    for (const entry of [stdout1[0], stdout2[0], stderr1[0]] as any[]) {
      expect(entry.step).toBeUndefined();
      expect(entry.meta).toMatchObject({
        channel: entry.msg === "err-line-1" ? "stderr" : "stdout",
        jobId: output.jobId,
        kind: "bash",
        label: "job-log-command",
      });
      expect(entry.msg).not.toMatch(/INFO|WARN|ERROR|\\d{4}-\\d{2}-\\d{2}/);
      const ts = parseTs(entry.ts);
      expect(ts).toBeGreaterThanOrEqual(before.getTime() - 2000);
      expect(ts).toBeLessThanOrEqual(after.getTime() + 2000);
    }

    const eventPayloads: any[] = [];
    const eventsRepo = (engine as any).events;
    const events = await eventsRepo.select().execute();
    for (const evt of events) {
      if (evt.taskId !== pushed.id || evt.classification !== TaskEventType.LOG)
        continue;
      const payload: any = evt.payload;
      if (Array.isArray(payload)) eventPayloads.push(...payload);
      else if (typeof payload === "string") {
        try {
          eventPayloads.push(...(JSON.parse(payload) as any[]));
        } catch {
          // ignore malformed payloads
        }
      }
    }
    expect(eventPayloads.length).toBeGreaterThan(0);
    for (const msg of ["out-line-1", "out-line-2", "err-line-1"]) {
      const matches = eventPayloads.filter((e) => e.msg === msg);
      expect(matches).toHaveLength(1);
      expect(matches[0].step).toBeUndefined();
      expect(matches[0].meta).toMatchObject({
        channel: msg === "err-line-1" ? "stderr" : "stdout",
        jobId: output.jobId,
      });
      expect(matches[0].level).toBe(msg === "err-line-1" ? "error" : "info");
    }
    expect(engine.droppedLogs).toBe(0);
  });
});
