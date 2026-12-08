/**
 * Zero's sockets inside the end-to-end channel: the browser's Zero client syncs the Code replica
 * (`zero/schema.ts`) with the zero-cache inside impactd, and its WebSocket is carried, many at once, in
 * the same admitted channel as `CodeRpcs`. They are binary records whose first byte says what they carry
 * (`RpcSocket.ts` of the code channel: `0x40` is RPC, `0x01`-`0x05` the terminal, `0x10`-`0x12` files);
 * Zero's are {@link ZERO_FRAME}, the channel's `onFrame` gets them.
 *
 * After the tag, every frame names its stream (a big-endian u32 the browser picks, unique on the
 * channel), then:
 *
 *   open    0x20  UTF-8 JSON `{ path, protocol }`: the URL path and query Zero dials
 *                 (`/sync/v57/connect?...`) and its Sec-WebSocket-Protocol (auth and initConnection)
 *   opened  0x21  nothing: the daemon reached its zero-cache, frames may flow
 *   data    0x22  one flags byte (1: the message's last piece; 2: a binary message, else UTF-8 text),
 *                 then a piece of one WebSocket message; a message is cut in pieces of at most
 *                 {@link MAX_ZERO_PIECE_BYTES} (the relay closes frames over 4 MiB) and its pieces go out back
 *                 to back. zero-cache sends its pokes' rows as binary messages, everything else is text
 *   close   0x23  a big-endian u16 close code, then the UTF-8 reason, in either direction; the stream
 *                 is over
 *
 * The daemon answers an `open` it can't serve (Zero is off, or its zero-cache isn't up) with a `close`
 * ({@link ZERO_UNAVAILABLE_CLOSE_CODE}). When the channel itself ends, every stream on it ends with 1006,
 * and Zero dials again on the next channel. Only a daemon that announced `zero.v1` (`Capabilities.ts`)
 * is sent an `open`.
 *
 * Imports nothing (not even `effect`): the browser, impactd and the daemon's tests share this file. The
 * {@link ZeroSocketMux} is the browser's side: its sockets are what Zero's `createWebSocket` returns.
 */

/** The channel record tags of a Zero stream. */
export const ZERO_FRAME = { open: 0x20, opened: 0x21, data: 0x22, close: 0x23 } as const;
export type ZeroFrameTag = (typeof ZERO_FRAME)[keyof typeof ZERO_FRAME];

/** Largest piece of a Zero message per frame. */
export const MAX_ZERO_PIECE_BYTES = 256 * 1024;

/** The daemon can't serve Zero now: switched off, still starting, or failed ("try again later"). */
export const ZERO_UNAVAILABLE_CLOSE_CODE = 1013;

/** A stream ended because the channel under it did. */
export const ZERO_CHANNEL_GONE_CLOSE_CODE = 1006;

/** One decoded Zero frame. */
export type ZeroFrame =
  | { readonly type: "open"; readonly stream: number; readonly path: string; readonly protocol: string }
  | { readonly type: "opened"; readonly stream: number }
  | {
      readonly type: "data";
      readonly stream: number;
      readonly last: boolean;
      readonly binary: boolean;
      readonly piece: Uint8Array;
    }
  | { readonly type: "close"; readonly stream: number; readonly code: number; readonly reason: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Whether a channel record tag is a Zero frame's. */
export const isZeroFrameTag = (tag: number): tag is ZeroFrameTag => tag >= ZERO_FRAME.open && tag <= ZERO_FRAME.close;

const frame = (tag: ZeroFrameTag, stream: number, body: Uint8Array, prefix?: number): Uint8Array<ArrayBuffer> => {
  const head = prefix === undefined ? 5 : 6;
  const bytes = new Uint8Array(head + body.byteLength);
  bytes[0] = tag;
  new DataView(bytes.buffer).setUint32(1, stream >>> 0, false);
  if (prefix !== undefined) bytes[5] = prefix;
  bytes.set(body, head);
  return bytes;
};

/** An `open` record (tag included). */
export const encodeZeroOpen = (stream: number, path: string, protocol: string): Uint8Array<ArrayBuffer> =>
  frame(ZERO_FRAME.open, stream, encoder.encode(JSON.stringify({ path, protocol })));

/** An `opened` record. */
export const encodeZeroOpened = (stream: number): Uint8Array<ArrayBuffer> =>
  frame(ZERO_FRAME.opened, stream, new Uint8Array(0));

/** A WebSocket message: text, or the bytes of a binary one. */
export type ZeroMessage = string | Uint8Array;

/** The `data` records of one message, its pieces in order. */
export const encodeZeroMessage = (stream: number, message: ZeroMessage): Array<Uint8Array<ArrayBuffer>> => {
  const binary = typeof message !== "string";
  const bytes = binary ? message : encoder.encode(message);
  const frames: Array<Uint8Array<ArrayBuffer>> = [];
  for (let offset = 0; offset < bytes.byteLength || frames.length === 0; offset += MAX_ZERO_PIECE_BYTES) {
    const piece = bytes.subarray(offset, offset + MAX_ZERO_PIECE_BYTES);
    const last = offset + MAX_ZERO_PIECE_BYTES >= bytes.byteLength;
    frames.push(frame(ZERO_FRAME.data, stream, piece, (last ? 1 : 0) | (binary ? 2 : 0)));
  }
  return frames;
};

/** A `close` record; the reason is cut to fit a WebSocket close (123 bytes). */
export const encodeZeroClose = (stream: number, code: number, reason: string): Uint8Array<ArrayBuffer> => {
  let text = reason;
  while (encoder.encode(text).byteLength > 123) text = text.slice(0, -1);
  const body = encoder.encode(`  ${text}`);
  new DataView(body.buffer).setUint16(0, code & 0xffff, false);
  return frame(ZERO_FRAME.close, stream, body);
};

/**
 * A Zero record's body (what follows the tag) as a frame, or `undefined` when it is malformed: the
 * receiver drops it.
 */
export const decodeZeroFrame = (tag: number, body: Uint8Array): ZeroFrame | undefined => {
  if (!isZeroFrameTag(tag) || body.byteLength < 4) return undefined;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const stream = view.getUint32(0, false);
  const rest = body.subarray(4);
  switch (tag) {
    case ZERO_FRAME.open: {
      try {
        const parsed: unknown = JSON.parse(decoder.decode(rest));
        if (typeof parsed !== "object" || parsed === null) return undefined;
        const { path, protocol } = parsed as { path?: unknown; protocol?: unknown };
        if (typeof path !== "string" || typeof protocol !== "string") return undefined;
        return { type: "open", stream, path, protocol };
      } catch {
        return undefined;
      }
    }
    case ZERO_FRAME.opened:
      return { type: "opened", stream };
    case ZERO_FRAME.data:
      if (rest.byteLength < 1) return undefined;
      return {
        type: "data",
        stream,
        last: (rest[0]! & 1) === 1,
        binary: (rest[0]! & 2) === 2,
        piece: rest.subarray(1),
      };
    case ZERO_FRAME.close: {
      if (rest.byteLength < 2) return undefined;
      const code = new DataView(rest.buffer, rest.byteOffset, rest.byteLength).getUint16(0, false);
      return { type: "close", stream, code, reason: decoder.decode(rest.subarray(2)) };
    }
  }
};

/**
 * Puts a message's pieces back together; `push` returns the message once its last piece came: its text, or a binary
 * one's bytes (a fresh `ArrayBuffer`, what a WebSocket with `binaryType` `arraybuffer` hands out).
 */
export class ZeroMessageAssembler {
  #pieces: Array<Uint8Array> = [];
  #size = 0;

  push(piece: Uint8Array, last: boolean, binary = false): string | ArrayBuffer | undefined {
    this.#pieces.push(piece);
    this.#size += piece.byteLength;
    if (!last) {
      this.#pieces[this.#pieces.length - 1] = piece.slice();
      return undefined;
    }
    const whole = new Uint8Array(this.#size);
    let offset = 0;
    for (const each of this.#pieces) {
      whole.set(each, offset);
      offset += each.byteLength;
    }
    this.#pieces = [];
    this.#size = 0;
    return binary ? whole.buffer : decoder.decode(whole);
  }
}

/** Sends one record on the channel; `false` once the channel can't take it (it ended). */
export type ZeroRecordSink = (record: Uint8Array<ArrayBuffer>) => boolean;

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** An event with the fields Zero reads of a WebSocket's `message` and `close` events. */
const event = <A extends object>(type: string, fields: A): Event & A => Object.assign(new Event(type), fields);

/**
 * One Zero socket inside the channel, with the WebSocket surface Zero uses (`url`, `readyState`,
 * `send`, `close`, the `open` / `message` / `close` / `error` events). Made by {@link ZeroSocketMux}.
 */
export class ZeroChannelSocket extends EventTarget {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;

  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  readonly extensions = "";
  readonly bufferedAmount = 0;
  #state: number = CONNECTING;
  readonly #assembler = new ZeroMessageAssembler();
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocol: string,
    readonly stream: number,
    readonly sink: ZeroRecordSink,
    private readonly forget: (stream: number) => void,
  ) {
    super();
  }

  get readyState(): number {
    return this.#state;
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.#state !== OPEN) return;
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      throw new TypeError("Zero sockets in the Code channel carry no Blob");
    }
    const message: ZeroMessage =
      typeof data === "string"
        ? data
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data as ArrayBufferLike);
    for (const record of encodeZeroMessage(this.stream, message)) {
      if (!this.sink(record)) return this.ended(ZERO_CHANNEL_GONE_CLOSE_CODE, "channel closed");
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.#state === CLOSING || this.#state === CLOSED) return;
    this.#state = CLOSING;
    this.sink(encodeZeroClose(this.stream, code, reason));
    this.ended(code, reason, true);
  }

  /** A frame of this stream from the daemon. */
  receive(frame: ZeroFrame): void {
    if (this.#state === CLOSED) return;
    switch (frame.type) {
      case "opened":
        if (this.#state !== CONNECTING) return;
        this.#state = OPEN;
        this.dispatch(new Event("open"));
        return;
      case "data": {
        const message = this.#assembler.push(frame.piece, frame.last, frame.binary);
        if (message !== undefined && this.#state === OPEN) {
          this.dispatch(event("message", { data: message }) as MessageEvent);
        }
        return;
      }
      case "close":
        this.ended(frame.code, frame.reason);
        return;
      case "open":
        return;
    }
  }

  /** The stream is over: `close` fires once, with `code`. */
  ended(code: number, reason: string, clean = false): void {
    if (this.#state === CLOSED) return;
    const wasConnecting = this.#state === CONNECTING;
    this.#state = CLOSED;
    this.forget(this.stream);
    if (wasConnecting && !clean) this.dispatch(new Event("error"));
    this.dispatch(event("close", { code, reason, wasClean: clean || code === 1000 }) as CloseEvent);
  }

  private dispatch(event: Event): void {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === "function") handler.call(this, event);
    this.dispatchEvent(event);
  }
}

/**
 * The browser's Zero streams on one channel: {@link open} is Zero's `createWebSocket`, {@link receive}
 * takes the channel's Zero records, {@link end} closes every stream when the channel goes.
 */
export class ZeroSocketMux {
  #next = 1;
  readonly #sockets = new Map<number, ZeroChannelSocket>();

  constructor(private readonly sink: ZeroRecordSink) {}

  /** A new stream to the daemon's zero-cache, dialing `url`'s path and query. */
  open(url: string, protocol: string): ZeroChannelSocket {
    const stream = this.#next;
    this.#next = this.#next >= 0xfffffffe ? 1 : this.#next + 1;
    const socket = new ZeroChannelSocket(url, protocol, stream, this.sink, (id) => this.#sockets.delete(id));
    this.#sockets.set(stream, socket);
    const parsed = new URL(url);
    if (!this.sink(encodeZeroOpen(stream, `${parsed.pathname}${parsed.search}`, protocol))) {
      queueMicrotask(() => socket.ended(ZERO_CHANNEL_GONE_CLOSE_CODE, "channel closed"));
    }
    return socket;
  }

  /** A Zero record from the channel (its tag, then its body). */
  receive(tag: number, body: Uint8Array): void {
    const frame = decodeZeroFrame(tag, body);
    if (frame === undefined) return;
    this.#sockets.get(frame.stream)?.receive(frame);
  }

  /** The channel ended: every stream closes with `code`. */
  end(code: number = ZERO_CHANNEL_GONE_CLOSE_CODE, reason = "channel closed"): void {
    for (const socket of [...this.#sockets.values()]) socket.ended(code, reason);
    this.#sockets.clear();
  }

  /** How many streams are open or opening. */
  get size(): number {
    return this.#sockets.size;
  }
}
