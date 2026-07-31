/**
 * Client for the Rust frame service (engine-rs `sangam-frames`, milestone 3):
 * one long-lived child process serving decode + compose requests over stdio
 * at ~2-3 ms/frame instead of ~110 ms/frame ffmpeg spawns.
 *
 * Protocol (engine-rs/README.md): newline-delimited JSON requests on stdin;
 * per request one JSON response line on stdout — success
 * {"id","ok":true,"width","height","bytes"} followed by exactly `bytes` of
 * raw RGB24, failure {"id","ok":false,"error"} with no payload.
 *
 * Enabled by SANGAM_RUST_FRAMES=1 (the renderer falls back to the ffmpeg
 * path when the binary is missing, the request shape is unsupported, or the
 * service errors — this is a fast path, never a correctness dependency).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ComposeLayer {
  path: string;
  /** Source time in seconds. */
  at: number;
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
}

export interface ComposeSpec {
  width: number;
  height: number;
  /** Bottom-up. */
  layers: ComposeLayer[];
}

interface Pending {
  resolve: (frame: { width: number; height: number; rgb: Buffer }) => void;
  reject: (err: Error) => void;
}

function defaultBinaryPath(): string {
  // engine/src/render/ → repo root → engine-rs/target/release.
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', '..', '..', 'engine-rs', 'target', 'release', 'sangam-frames');
}

export class RustFrameService {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer: Buffer = Buffer.alloc(0);
  /** When set, a binary payload of this size follows for this response. */
  private awaiting: { id: number; width: number; height: number; bytes: number } | null = null;
  private readonly binaryPath: string;

  constructor(binaryPath?: string) {
    this.binaryPath = binaryPath ?? process.env['SANGAM_RUST_FRAMES_BIN'] ?? defaultBinaryPath();
  }

  available(): boolean {
    return existsSync(this.binaryPath);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== null && this.child.exitCode === null) return this.child;
    const child = spawn(this.binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr.resume(); // never let a chatty stderr block the service
    child.on('exit', () => {
      const err = new Error('sangam-frames exited');
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.buffer = Buffer.alloc(0);
      this.awaiting = null;
    });
    process.once('exit', () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    });
    this.child = child;
    return child;
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // Alternate between JSON header lines and fixed-size binary payloads.
    for (;;) {
      if (this.awaiting !== null) {
        if (this.buffer.length < this.awaiting.bytes) return;
        const { id, width, height, bytes } = this.awaiting;
        const rgb = this.buffer.subarray(0, bytes);
        this.buffer = this.buffer.subarray(bytes);
        this.awaiting = null;
        const p = this.pending.get(id);
        this.pending.delete(id);
        p?.resolve({ width, height, rgb: Buffer.from(rgb) });
        continue;
      }
      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.buffer.subarray(0, nl).toString('utf8');
      this.buffer = this.buffer.subarray(nl + 1);
      let header: { id?: number; ok?: boolean; width?: number; height?: number; bytes?: number; error?: string };
      try {
        header = JSON.parse(line) as typeof header;
      } catch {
        continue; // not a protocol line — skip defensively
      }
      const id = header.id ?? 0;
      if (header.ok === true && header.bytes !== undefined) {
        this.awaiting = { id, width: header.width ?? 0, height: header.height ?? 0, bytes: header.bytes };
        continue;
      }
      const p = this.pending.get(id);
      this.pending.delete(id);
      p?.reject(new Error(header.error ?? 'sangam-frames error'));
    }
  }

  /** Compose a stack of layers; resolves to raw RGB24 at the requested size. */
  compose(spec: ComposeSpec): Promise<{ width: number; height: number; rgb: Buffer }> {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, compose: spec })}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(): void {
    this.child?.kill();
    this.child = null;
  }
}

/** Shared lazy singleton — one service process per renderer process. */
let shared: RustFrameService | null = null;

export function sharedRustFrames(): RustFrameService {
  if (shared === null) shared = new RustFrameService();
  return shared;
}
