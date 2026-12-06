import { JobError, JobRegistry } from "../../../src/jobs";
import { liveSpec, producerSpec } from "./job-helpers";

describe("JobRegistry create/list/output/kill", () => {
  let registry: JobRegistry;

  beforeEach(() => {
    registry = new JobRegistry();
  });

  afterEach(async () => {
    await registry.dispose();
  });

  it("creates a producer job, exposes its output, delivers its result once, and kills a live job", async () => {
    const view = registry.create(
      producerSpec({
        owner: "session-a",
        chunks: ["alpha\n", "beta\n"],
        result: "final-result",
      })
    );

    expect(view.status).toBe("running");
    expect(view.owner).toBe("session-a");

    const listed = registry.list("session-a");
    expect(listed.map((job) => job.id)).toContain(view.id);

    const settled = await registry.wait(view.id, 2000, "session-a");
    expect(settled.status).toBe("completed");
    expect(settled.finishedAt).toBeGreaterThanOrEqual(settled.startedAt);

    const read = registry.output(view.id, "session-a");
    const text = read.chunks.map((chunk) => chunk.text).join("");
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(read.lossy).toBe(false);
    expect(read.result).toBe("final-result");
    expect(read.job.status).toBe("completed");

    const reread = registry.output(view.id, "session-a");
    expect(reread.result).toBeUndefined();

    const live = liveSpec({ owner: "session-a", chunks: ["working\n"] });
    const liveView = registry.create(live.spec);
    expect(liveView.status).toBe("running");

    expect(registry.kill(liveView.id, "session-a", "user request")).toBe(
      "requested"
    );
    const killed = await registry.wait(liveView.id, 2000, "session-a");
    expect(killed.status).toBe("killed");
    expect(live.cancelReasons).toEqual(["user request"]);
    expect(registry.kill(liveView.id, "session-a")).toBe("already-finished");
  });

  it("rejects a job whose owner belongs to another session (JOB_FOREIGN_OWNER)", () => {
    const owned = registry.create(producerSpec({ owner: "session-a" }));
    const unowned = registry.create(producerSpec({ owner: undefined }));

    const listedForB = registry.list("session-b").map((job) => job.id);
    expect(listedForB).not.toContain(owned.id);
    expect(listedForB).toContain(unowned.id);

    expect(registry.list("session-a").map((job) => job.id)).toContain(owned.id);

    const expectForeign = (run: () => unknown): void => {
      let caught: unknown;
      try {
        run();
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(JobError);
      expect((caught as JobError).jobCode).toBe("JOB_FOREIGN_OWNER");
    };

    expectForeign(() => registry.get(owned.id, "session-b"));
    expectForeign(() => registry.output(owned.id, "session-b"));
    expectForeign(() => registry.kill(owned.id, "session-b"));

    expect(registry.get(unowned.id, "session-b").id).toBe(unowned.id);
    expect(registry.output(unowned.id, "session-b").job.id).toBe(unowned.id);
    expect(registry.get(owned.id, "session-a").id).toBe(owned.id);
  });
});
