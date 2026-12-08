/**
 * The tagged binary records of a browser connection that are not RPC (`RpcSocket.ts` of the channel: Zero's
 * `0x20`-`0x23`, later the terminal's and files'), handed to whoever serves them. The channel starts routing before
 * the admission check is done, so records that come before their listener (or before admission) wait, at most
 * {@link MAX_WAITING} of them; a listener gets the ones of its tags first, then the rest as they come.
 */
import type { TaggedFrame } from "../channel/effect.ts"

/** Records kept for a listener that is not there yet; beyond, the oldest go. */
const MAX_WAITING = 512

export interface FrameRouter {
  /** What the channel's `onFrame` calls. */
  readonly dispatch: (frame: TaggedFrame) => void
  /** Hands records whose tag `accepts` to `handler`, the waiting ones first. Returns the undo. */
  readonly listen: (accepts: (tag: number) => boolean, handler: (frame: TaggedFrame) => void) => () => void
}

/** A router with no listener yet. */
export const makeFrameRouter = (): FrameRouter => {
  const listeners = new Set<{ accepts: (tag: number) => boolean; handler: (frame: TaggedFrame) => void }>()
  let waiting: Array<TaggedFrame> = []
  return {
    dispatch: (frame) => {
      for (const listener of listeners) {
        if (listener.accepts(frame.tag)) return listener.handler(frame)
      }
      waiting.push({ tag: frame.tag, data: frame.data.slice() })
      if (waiting.length > MAX_WAITING) waiting.shift()
    },
    listen: (accepts, handler) => {
      const listener = { accepts, handler }
      listeners.add(listener)
      const mine = waiting.filter((frame) => accepts(frame.tag))
      waiting = waiting.filter((frame) => !accepts(frame.tag))
      for (const frame of mine) handler(frame)
      return () => void listeners.delete(listener)
    },
  }
}
