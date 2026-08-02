/**
 * Client for the Rust frame service (engine-rs `sangam-frames`, milestone 3):
 * one long-lived child process serving decode + compose requests over stdio
 * at ~2-3 ms/frame instead of ~110 ms/frame ffmpeg spawns.
 *
 * Protocol (engine-rs/README.md): newline-delimited JSON requests on stdin;
 * per request one JSON response line on stdout — success
 * {"id","ok":true,"width","height","bytes"} followed by exactly `bytes` of
 * raw RGB24, failure {"id","ok":false,"error"} with no payload. The
 * `capabilities` request rides the same framing with `bytes: 0` and carries
 * its answer in the header line.
 *
 * Enabled by SANGAM_RUST_FRAMES=1 (the renderer falls back to the ffmpeg
 * path when the binary is missing, the request shape is unsupported, or the
 * service errors — this is a fast path, never a correctness dependency).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One effect on a layer, shaped like `.sangam`'s Effect minus its id. */
export interface ComposeEffect {
  type: string;
  params: Record<string, unknown>;
}

export interface ComposeLayer {
  path: string;
  /**
   * Source time in seconds. Ignored for `kind: 'still'` (a still has no time
   * axis) — callers send 0 there to keep the wire shape uniform.
   */
  at: number;
  /** `'video'` (default) or `'still'` (an RGBA PNG read without a decoder). */
  kind?: 'video' | 'still';
  /**
   * `'contain'` (default: fit inside the frame preserving aspect) or `'none'`
   * (no resample — the layer keeps its authored pixel size and is placed by
   * `transform`). Cannot be inferred from the source dimensions, which is why
   * it is on the wire: a shape raster authored at 320x200 would otherwise be
   * blown up to the whole frame.
   */
  fit?: 'contain' | 'none';
  crop?: {
    left?: number;
    top?: number;
    right?: number;
    bottom?: number;
    /** Corner radius in OUTPUT pixels of this compose. */
    radius?: number;
    /** Edge feather in OUTPUT pixels. */
    feather?: number;
  };
  /** Ordered; applied at SOURCE resolution between the crop and the fit. */
  effects?: ComposeEffect[];
  /** x/y in output pixels from centre, scale/opacity percent, rotation degrees. */
  transform?: {
    x?: number;
    y?: number;
    scale?: number;
    rotation?: number;
    opacity?: number;
  };
}

export interface ComposeSpec {
  width: number;
  height: number;
  /** Bottom-up. */
  layers: ComposeLayer[];
}

/**
 * What one build of the service renders, as it reports itself.
 *
 * WHY THIS EXISTS AT ALL. The protocol ignores unknown OBJECT fields, which is
 * the right rule for an envelope and a trap for anything that changes the
 * picture: a client that sends `effects` to a service built before effects
 * existed gets a composited but UNGRADED frame back with `ok: true` on it, and
 * neither side can tell. The service cannot fix that — the field it must not
 * ignore is the one it has never heard of. The only fix is on this side: ask
 * once per process what the binary understands, and route on the answer rather
 * than on a list compiled into this file, which would drift the first time the
 * two are built from different commits.
 */
export interface RustCapabilities {
  protocol: number;
  requests: string[];
  layerKinds: string[];
  stillFormats: string[];
  fit: string[];
  blendModes: string[];
  effects: string[];
  cropReveal: boolean;
}

/**
 * What a service that cannot answer `capabilities` must be assumed to render:
 * milestone 2, the last build before the handshake existed. It errors on the
 * request (there is no `path` to parse it as a frame request), so a REFUSAL is
 * the signal — never a crash, and never an optimistic guess.
 *
 * `effects: []` and `layerKinds: ['video']` are what make that assumption safe:
 * every milestone-3 feature routes off a list this object leaves empty, so an
 * old binary can only ever be sent the requests it was built to serve.
 */
export const MILESTONE_2_CAPABILITIES: RustCapabilities = {
  protocol: 1,
  requests: ['frame', 'compose'],
  layerKinds: ['video'],
  stillFormats: [],
  fit: ['contain'],
  blendModes: [],
  effects: [],
  cropReveal: false,
};

interface Response {
  width: number;
  height: number;
  rgb: Buffer;
  /** Present only on a `capabilities` response. */
  capabilities?: RustCapabilities;
}

interface Pending {
  resolve: (res: Response) => void;
  reject: (err: Error) => void;
}

/**
 * The service answered, and the answer was "no" — an `ok: false` line.
 *
 * A distinct type rather than a message prefix, because the caller has to tell
 * "this build refuses that composition" (a designed answer: fall back for this
 * frame, keep the service) from "the child is gone" (nothing was answered).
 * Sniffing the message would make that distinction depend on Rust's wording.
 */
export class RustServiceRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RustServiceRefusal';
  }
}

function isServiceRefusal(err: unknown): boolean {
  return err instanceof RustServiceRefusal;
}

/**
 * A child's stdio pipes are Sockets on every platform Node supports piping on,
 * but the stream types do not promise ref/unref, so both are called defensively
 * rather than cast away.
 */
type Refable = { ref?: () => void; unref?: () => void };

function ref(stream: unknown): void {
  (stream as Refable).ref?.();
}

function unref(stream: unknown): void {
  (stream as Refable).unref?.();
}

/** Cargo appends `.exe` on Windows; nothing else does. */
export const RUST_FRAMES_BIN = `sangam-frames${process.platform === 'win32' ? '.exe' : ''}`;

function defaultBinaryPath(): string {
  // engine/src/render/ → repo root → engine-rs/target/release.
  //
  // The suffix is not cosmetic. Without it `available()` is an existsSync on a
  // filename cargo never writes, so on Windows — the ONLY shipping platform —
  // a binary that had just built and passed its own 45 tests was invisible,
  // `SANGAM_RUST_FRAMES=1` did nothing, and it said nothing while doing it.
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', '..', '..', 'engine-rs', 'target', 'release', RUST_FRAMES_BIN);
}

export class RustFrameService {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  /** When set, a binary payload of this size follows for this response. */
  private awaiting: {
    id: number;
    width: number;
    height: number;
    bytes: number;
    capabilities?: RustCapabilities;
  } | null = null;
  private readonly binaryPath: string;
  /** Asked once per process and cached; see RustCapabilities for why. */
  private caps: RustCapabilities | null = null;

  constructor(binaryPath?: string) {
    this.binaryPath = binaryPath ?? process.env['SANGAM_RUST_FRAMES_BIN'] ?? defaultBinaryPath();
  }

  /** Where this instance will look — named in the decline so it is diagnosable. */
  get binary(): string {
    return this.binaryPath;
  }

  available(): boolean {
    return existsSync(this.binaryPath);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== null && this.child.exitCode === null) return this.child;
    const child = spawn(this.binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr.resume(); // never let a chatty stderr block the service
    unref(child.stderr); // stderr never carries a response, so never hold on it
    const dead = (err: Error): void => {
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.buffer = Buffer.alloc(0);
      this.awaiting = null;
      this.refIdle();
      // Drop it so the next request spawns a fresh process rather than
      // writing into a corpse — a service that crashed on one composition
      // must not disable the fast path for the rest of the session.
      if (this.child === child) this.child = null;
    };
    child.on('exit', () => dead(new Error('sangam-frames exited')));
    // A binary that exists but cannot be executed (wrong architecture, no +x)
    // emits 'error' and may never emit 'exit'. Without this the pending
    // promise never settles and the RENDERER hangs — a fast path taking the
    // whole viewer down with it, which is the one thing it must never do.
    child.on('error', (err) => dead(err));
    process.once('exit', () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    });
    this.child = child;
    this.refIdle();
    return child;
  }

  /**
   * Hold the event loop open only while a request is in flight.
   *
   * A long-lived child with piped stdio keeps Node alive forever, so the
   * FIRST version of this class quietly turned every CLI that rendered one
   * frame — the goldens runner, a script, an MCP one-shot — into a process
   * that never exits. Unconditionally unref'ing is the other wrong answer: a
   * pending promise does not itself hold the loop open, so a program whose
   * only remaining work is `await compose(…)` would exit mid-render.
   *
   * So: referenced while `pending` is non-empty, unreferenced when idle. The
   * exit handler above kills the child, so an unreferenced service does not
   * leak a process.
   */
  private refIdle(): void {
    const child = this.child;
    if (child === null) return;
    if (this.pending.size > 0) {
      child.ref();
      ref(child.stdin);
      ref(child.stdout);
    } else {
      child.unref();
      unref(child.stdin);
      unref(child.stdout);
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // Alternate between JSON header lines and fixed-size binary payloads.
    for (;;) {
      if (this.awaiting !== null) {
        if (this.buffer.length < this.awaiting.bytes) return;
        const { id, width, height, bytes, capabilities } = this.awaiting;
        const rgb = this.buffer.subarray(0, bytes);
        this.buffer = this.buffer.subarray(bytes);
        this.awaiting = null;
        const p = this.pending.get(id);
        this.pending.delete(id);
        this.refIdle();
        p?.resolve({
          width,
          height,
          rgb: Buffer.from(rgb),
          ...(capabilities !== undefined ? { capabilities } : {}),
        });
        continue;
      }
      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.buffer.subarray(0, nl).toString('utf8');
      this.buffer = this.buffer.subarray(nl + 1);
      let header: {
        id?: number;
        ok?: boolean;
        width?: number;
        height?: number;
        bytes?: number;
        error?: string;
        capabilities?: RustCapabilities;
      };
      try {
        header = JSON.parse(line) as typeof header;
      } catch {
        continue; // not a protocol line — skip defensively
      }
      const id = header.id ?? 0;
      if (header.ok === true && header.bytes !== undefined) {
        // A capabilities response is ordinary success framing with bytes: 0,
        // so it needs no new state here — only the payload carried alongside.
        this.awaiting = {
          id,
          width: header.width ?? 0,
          height: header.height ?? 0,
          bytes: header.bytes,
          ...(header.capabilities !== undefined ? { capabilities: header.capabilities } : {}),
        };
        continue;
      }
      const p = this.pending.get(id);
      this.pending.delete(id);
      this.refIdle();
      p?.reject(new RustServiceRefusal(header.error ?? 'sangam-frames error'));
    }
  }

  /** One request line out, one response in; `id` correlates them. */
  private request(body: Record<string, unknown>): Promise<Response> {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.refIdle();
      child.stdin.write(`${JSON.stringify({ id, ...body })}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          this.refIdle();
          reject(err);
        }
      });
    });
  }

  /** Compose a stack of layers; resolves to raw RGB24 at the requested size. */
  async compose(spec: ComposeSpec): Promise<{ width: number; height: number; rgb: Buffer }> {
    const { width, height, rgb } = await this.request({ compose: spec });
    return { width, height, rgb };
  }

  /**
   * What this binary renders, asked once and cached for the process.
   *
   * Three outcomes, and the difference between the last two is the whole point:
   *
   *  - a `capabilities` object → that build, cached.
   *  - a REFUSAL (`ok: false`) → a service that has never heard of the
   *    request, i.e. milestone 2 or older. That is an ANSWER, not a failure:
   *    MILESTONE_2_CAPABILITIES is cached and the caller keeps using the fast
   *    path for the compositions that build does serve.
   *  - the child died, or the write failed → we do not know, so return null
   *    and cache NOTHING. The caller falls back to ffmpeg for this frame and
   *    asks again on the next one, instead of pinning a transient crash into
   *    a permanent downgrade.
   */
  async capabilities(): Promise<RustCapabilities | null> {
    if (this.caps !== null) return this.caps;
    let res: Response;
    try {
      res = await this.request({ capabilities: true });
    } catch (err) {
      // An `ok: false` line rejects with the service's own error text; a dead
      // child rejects with ours. Only the former is an answer about the build.
      if (isServiceRefusal(err)) {
        this.caps = MILESTONE_2_CAPABILITIES;
        return this.caps;
      }
      return null;
    }
    // ok:true with no capabilities payload should not happen; treat it the way
    // a refusal is treated rather than inventing a capability set.
    this.caps = res.capabilities ?? MILESTONE_2_CAPABILITIES;
    return this.caps;
  }

  close(): void {
    this.child?.kill();
    this.child = null;
    this.caps = null;
  }

  /**
   * Close and wait for the process to really be gone.
   *
   * `close()` kills and returns; the child is still exiting. That is harmless
   * on POSIX, where unlinking a file someone still has open is allowed, and it
   * is not harmless on Windows, where the media stays LOCKED until the last
   * handle closes — so a caller that deletes the file it just rendered gets
   * `EBUSY` on the platform that ships and nothing anywhere else.
   */
  async closeAndWait(): Promise<void> {
    const child = this.child;
    this.close();
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      child.once('exit', done);
      child.once('error', done);
      // Never hang a teardown on a process that will not die.
      setTimeout(done, 5000).unref?.();
    });
  }
}

/** Shared lazy singleton — one service process per renderer process. */
let shared: RustFrameService | null = null;

export function sharedRustFrames(): RustFrameService {
  if (shared === null) shared = new RustFrameService();
  return shared;
}

/**
 * Stop the shared service and forget it.
 *
 * Tests need this on Windows and not on Linux, which is why it did not exist:
 * the service keeps decoders open on the media it was asked about, and Windows
 * refuses to unlink an open file, so tearing down a temp media directory threw
 * `EBUSY` while POSIX quietly allowed it. Production has no use for it — the
 * process exiting is the close.
 */
export async function closeSharedRustFrames(): Promise<void> {
  const svc = shared;
  shared = null;
  await svc?.closeAndWait();
}
