/**
 * Which mode the server starts in.
 *
 * The reason this needs a test at all: in a packaged `.mcpb` the value comes
 * from `${user_config.connect_url}`, a template the HOST substitutes. An
 * optional field the user left blank can arrive as an empty string, as
 * whitespace, or — if a host ever fails to substitute — as the placeholder
 * text itself. Every one of those must mean standalone. Getting it wrong
 * points live mode at nonsense and every tool call fails with a network
 * error, which reads like a broken install rather than an unset field.
 */

import { describe, expect, it, vi } from 'vitest';
import { liveUrlFromEnv } from '../src/server.ts';
import { normalizeConnectUrl } from '../src/live-proxy.ts';

describe('liveUrlFromEnv', () => {
  it('an unset, empty or whitespace value means standalone', () => {
    expect(liveUrlFromEnv(undefined)).toBeNull();
    expect(liveUrlFromEnv('')).toBeNull();
    expect(liveUrlFromEnv('   ')).toBeNull();
  });

  it('accepts the address the manifest tells people to use', () => {
    expect(liveUrlFromEnv('http://127.0.0.1:5175/api/command')).toBe(
      'http://127.0.0.1:5175/api/command',
    );
    expect(liveUrlFromEnv('  http://localhost:5175/api/command  ')).toBe(
      'http://localhost:5175/api/command',
    );
    expect(liveUrlFromEnv('https://sangam.internal/api/command')).toBe(
      'https://sangam.internal/api/command',
    );
  });

  it('falls back to standalone — with a reason — on text that is not a URL', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // The failure mode this exists for: an unsubstituted manifest template.
      expect(liveUrlFromEnv('${user_config.connect_url}')).toBeNull();
      expect(liveUrlFromEnv('127.0.0.1:5175')).toBeNull();
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0])).toContain('standalone');
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a non-http scheme rather than trying to speak it', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(liveUrlFromEnv('file:///etc/passwd')).toBeNull();
      expect(liveUrlFromEnv('ws://127.0.0.1:5175')).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('normalizeConnectUrl', () => {
  /**
   * Everything else in the system names the ENDPOINT — the host prints it at
   * boot, the packaged manifest describes it, and the 404 you get when it is
   * wrong says "POST /api/command … are the only routes". So pasting the full
   * endpoint is the obvious reading, and it used to build
   * /api/command/api/command and fail EVERY tool call with not_found.
   */
  it('accepts the base URL and the full endpoint alike', () => {
    expect(normalizeConnectUrl('http://127.0.0.1:5175')).toBe('http://127.0.0.1:5175');
    expect(normalizeConnectUrl('http://127.0.0.1:5175/')).toBe('http://127.0.0.1:5175');
    expect(normalizeConnectUrl('http://127.0.0.1:5175/api/command')).toBe('http://127.0.0.1:5175');
    expect(normalizeConnectUrl('http://127.0.0.1:5175/api/command/')).toBe('http://127.0.0.1:5175');
    expect(normalizeConnectUrl('  http://127.0.0.1:5175/api/command  ')).toBe('http://127.0.0.1:5175');
  });

  it('leaves a path that is not the endpoint alone', () => {
    // Somebody behind a reverse proxy on a sub-path meant that path.
    expect(normalizeConnectUrl('https://box.local/sangam')).toBe('https://box.local/sangam');
    expect(normalizeConnectUrl('https://box.local/sangam/api/command')).toBe('https://box.local/sangam');
  });
});
