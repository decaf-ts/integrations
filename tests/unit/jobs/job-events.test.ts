import type { JobEvent } from "../../../src/jobs";
import { JobRegistry } from "../../../src/jobs";
import { delay, liveSpec, producerSpec } from "./job-helpers";

describe("JobRegistry settlement events", () => {
  let registry: JobRegistry;

  beforeEach(() => {
    registry = new JobRegistry();
  });

  afterEach(async () => {
    await registry.dispose();
  });

  it("emits exactly one settled event per job and reports the cause", async () => {
    const events: JobEvent[] = [];
    const unsubscribe = registry.events.subscribe(
      { owners: "all" },
      (event) => events.push(event)
    );

    try {
      const view = registry.create(producerSpec({ owner: "session-a" }));
      const settled = await registry.wait(view.id, 2000, "session-a");
      expect(settled.status).toBe("completed");

      // Give any stray duplicate settlement a chance to surface.
      await delay(100);

      const settlementEvents = events.filter(
        (event) => event.type === "settled" && event.job.id === view.id
      );
      expect(settlementEvents).toHaveLength(1);
      const [event] = settlementEvents;
      expect(event.type).toBe("settled");
      if (event.type === "settled") {
        expect(event.cause).toBe("producer");
        expect(event.job.status).toBe("completed");
      }

      expect(registry.kill(view.id, "session-a")).toBe("already-finished");

      await delay(50);
      expect(
        events.filter(
          (candidate) =>
            candidate.type === "settled" && candidate.job.id === view.id
        )
      ).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it("emits a single settled event with cause kill when a live job is cancelled", async () => {
    const live = liveSpec({ owner: "session-a" });
    const events: JobEvent[] = [];
    const unsubscribe = registry.events.subscribe(
      { owners: "all" },
      (event) => events.push(event)
    );

    try {
      const view = registry.create(live.spec);
      expect(registry.kill(view.id, "session-a", "stop it")).toBe("requested");
      const settled = await registry.wait(view.id, 2000, "session-a");
      expect(settled.status).toBe("killed");

      await delay(50);
      const settlementEvents = events.filter(
        (event) => event.type === "settled" && event.job.id === view.id
      );
      expect(settlementEvents).toHaveLength(1);
      if (settlementEvents[0].type === "settled") {
        expect(settlementEvents[0].cause).toBe("kill");
      }
    } finally {
      unsubscribe();
    }
  });
});
