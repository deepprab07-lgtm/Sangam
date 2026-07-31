/**
 * User preferences that belong to the person, not the project: whether the
 * first-run setup has been completed, and the default transcription language
 * pair. Project-scoped state lives in the .sangam document; this is the small
 * set of choices a user makes once and expects the app to remember.
 *
 * localStorage may be unavailable (Electron with storage disabled, private
 * contexts, tests) — every read falls back to the default and every write is
 * best-effort, so a locked-down environment loses persistence, not function.
 */

export interface LangPair {
  id: string;
  label: string;
  hint: string;
}

/**
 * `id` is passed straight to transcribe's langMode (mcp/src/transcribe.ts).
 * Hinglish is first because it is the wedge: Hindi speech romanized, English
 * left as English, code-switching handled mid-sentence.
 */
export const LANG_PAIRS: LangPair[] = [
  { id: 'hinglish', label: 'Hindi → Hinglish', hint: 'Romanized Hindi, English stays English' },
  { id: 'hi', label: 'Hindi (Devanagari)', hint: 'Hindi transcribed in Devanagari script' },
  { id: 'en', label: 'English', hint: 'English only' },
];

const KEYS = {
  onboarded: 'sangam.onboarded.v1',
  langMode: 'sangam.langMode',
} as const;

function read(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Preferences just don't persist — never a hard failure.
  }
}

export function hasOnboarded(): boolean {
  return read(KEYS.onboarded) === 'yes';
}

export function markOnboarded(): void {
  write(KEYS.onboarded, 'yes');
}

/** Test/settings seam: lets "show me the setup again" work. */
export function resetOnboarding(): void {
  try {
    globalThis.localStorage?.removeItem(KEYS.onboarded);
  } catch {
    /* ignore */
  }
}

export function getLangMode(): string {
  const stored = read(KEYS.langMode);
  return LANG_PAIRS.some((p) => p.id === stored) ? (stored as string) : 'hinglish';
}

export function setLangMode(mode: string): void {
  write(KEYS.langMode, mode);
}
