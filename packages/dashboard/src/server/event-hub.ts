import type { ChangeCursor, TraceStore } from "@tracecage/core";
import type { SseEventMap, SseEventName } from "../shared/api-types.js";

export interface HubEvent<K extends SseEventName = SseEventName> {
  /** Monotonically increasing sequence used as the SSE id. */
  seq: number;
  event: K;
  data: SseEventMap[K];
}

type Subscriber = (event: HubEvent) => void;

/**
 * Polls `store.getChangesSince` and fans changes out to SSE subscribers.
 * Polling (not in-process hooks) is required because `tracecage run` writes
 * to the same SQLite file from a different process. Polling only runs while
 * at least one subscriber is connected.
 */
export class EventHub {
  private subscribers = new Set<Subscriber>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private cursor: ChangeCursor | null = null;
  private seq = 0;

  constructor(
    private readonly store: TraceStore,
    private readonly pollIntervalMs = 500,
  ) {}

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Current cursor, seeded from the DB max on first use. */
  currentCursor(): ChangeCursor {
    if (!this.cursor) this.cursor = this.store.getChangesSince(EMPTY_CURSOR).cursor;
    return this.cursor;
  }

  subscribe(fn: Subscriber): () => void {
    this.currentCursor();
    this.subscribers.add(fn);
    if (this.timer === null) {
      this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
      this.timer.unref?.();
    }
    return () => {
      this.subscribers.delete(fn);
      if (this.subscribers.size === 0 && this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  private poll(): void {
    if (!this.cursor) return;
    const changes = this.store.getChangesSince(this.cursor);
    this.cursor = changes.cursor;

    const emit = <K extends SseEventName>(event: K, data: SseEventMap[K]) => {
      const hubEvent = { seq: ++this.seq, event, data };
      for (const fn of this.subscribers) {
        try {
          fn(hubEvent);
        } catch {
          // a broken subscriber must not break the poll loop
        }
      }
    };

    for (const run of changes.runs) {
      emit("run.updated", { run, summary: this.store.getRunSummary(run.id) });
    }
    for (const invocation of changes.invocations) emit("invocation.created", invocation);
    for (const event of changes.events) emit("run_event.created", event);
  }

  close(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.subscribers.clear();
  }
}

const EMPTY_CURSOR: ChangeCursor = { runsUpdatedAt: 0, invocationId: 0, eventId: 0 };
