import type {
  JobEvent,
  JobEventFilter,
  JobEventListener,
} from "./types";

interface Subscription {
  filter: JobEventFilter;
  listener: JobEventListener;
}

export class JobEventHub {
  private readonly subscriptions = new Set<Subscription>();

  constructor(private readonly warn: (message: string) => void = () => undefined) {}

  subscribe(
    filter: JobEventFilter,
    listener: JobEventListener
  ): () => void {
    const subscription: Subscription = { filter, listener };
    this.subscriptions.add(subscription);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.subscriptions.delete(subscription);
    };
  }

  emit(event: JobEvent, owner: string | undefined): void {
    for (const subscription of [...this.subscriptions]) {
      const { filter } = subscription;
      if ("owner" in filter && owner !== filter.owner) continue;
      try {
        subscription.listener(event);
      } catch (error: unknown) {
        this.warn(
          `jobs: event listener threw on ${event.type}: ${String(error)}`
        );
      }
    }
  }
}
