import { EventEmitter } from "node:events";

/**
 * In-process pub/sub, one topic per channel. Single app instance, so no Redis.
 *
 * Payloads here are DOORBELLS, not deliveries: `wake` means "something became
 * claimable", and the widget then calls /claim. Exactly-once playback lives in
 * Postgres (a guarded UPDATE), never in this bus — so a duplicate event, a
 * reconnect, or two open OBS sources can never double-play.
 */
export type BusEvent =
  | { type: "wake"; reason: "ready" | "resumed" | "bumped" }
  | { type: "queue-changed" }
  | { type: "settings-changed" }
  | { type: "backend"; state: "ready" | "warming" | "down" }
  | { type: "preview"; on: boolean; item?: unknown; until?: number }
  | { type: "control"; action: "skip" | "stop" | "replay"; itemId?: string; nonce: string }
  | { type: "revoked"; graceUntil: number };

class Bus {
  private emitter = new EventEmitter();

  constructor() {
    // An 8-hour stream can accumulate dashboard tabs + widget reconnects.
    this.emitter.setMaxListeners(200);
  }

  broadcast(channelId: string, event: BusEvent): void {
    this.emitter.emit(channelId, event);
  }

  subscribe(channelId: string, fn: (e: BusEvent) => void): () => void {
    this.emitter.on(channelId, fn);
    return () => this.emitter.off(channelId, fn);
  }

  listenerCount(channelId: string): number {
    return this.emitter.listenerCount(channelId);
  }
}

export const bus = new Bus();
