import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "pino";
import { logger } from "./logger.js";

/**
 * Ambient log context keyed by messageId.
 *
 * A request id dies at the first boundary, and a TTS message crosses at least
 * four contexts — EventSub notification, worker tick, the plomtts call, and the
 * widget's playback report — three of which have no HTTP request at all. Only a
 * messageId threaded through all of them lets `jq 'select(.messageId==...)'`
 * reconstruct a whole lifecycle, across process restarts.
 *
 * Threading it by hand would mean it is missing from exactly the error paths
 * where it matters most, so it lives in AsyncLocalStorage.
 */
export const als = new AsyncLocalStorage<{ log: Logger }>();

export interface MessageContext {
  messageId: string;
  channel: string;
  voice?: string;
}

export function withMessage<T>(fields: MessageContext, fn: () => T): T {
  return als.run({ log: logger.child(fields) }, fn);
}

/** Falls back to the root logger, so a call outside a context never throws. */
export const log = (): Logger => als.getStore()?.log ?? logger;
