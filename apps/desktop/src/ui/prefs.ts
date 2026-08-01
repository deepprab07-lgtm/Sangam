/**
 * User preferences that belong to the person, not the project: whether the
 * first-run setup has been completed, the default transcription language
 * pair, and which projects they have had open. Project-scoped state lives in
 * the .sangam document; this is the small set of choices a user makes once and
 * expects the app to remember.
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
  shortcuts: 'sangam.shortcuts',
  reducedMotion: 'sangam.reducedMotion',
  uiScale: 'sangam.uiScale',
  uiLanguage: 'sangam.uiLanguage',
  recentProjects: 'sangam.recentProjects.v1',
} as const;

/** Fired when any preference changes, so live UI can react without a reload. */
export const PREFS_EVENT = 'sangam:prefs-changed';

function announce(): void {
  globalThis.dispatchEvent?.(new CustomEvent(PREFS_EVENT));
}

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
  announce();
}

/**
 * The Doc 04 §5 editor keymap. Defaults ON — editors live on JKL — but stays
 * a real switch: it was turned off once while a dead engine host looked like
 * a typing bug, and a user who hits that again deserves the escape hatch
 * without editing source.
 */
export function getShortcutsEnabled(): boolean {
  return read(KEYS.shortcuts) !== 'off';
}

export function setShortcutsEnabled(on: boolean): void {
  write(KEYS.shortcuts, on ? 'on' : 'off');
  announce();
}

/** Doc 04 §8: reduced-motion mode kills all UI animation. */
export function getReducedMotion(): boolean {
  return read(KEYS.reducedMotion) === 'on';
}

export function setReducedMotion(on: boolean): void {
  write(KEYS.reducedMotion, on ? 'on' : 'off');
  applyReducedMotion();
  announce();
}

/** Reflect the pref onto the document root so CSS can switch on it. */
export function applyReducedMotion(): void {
  const root = globalThis.document?.documentElement;
  if (root === undefined) return;
  root.dataset.reducedMotion = getReducedMotion() ? 'on' : 'off';
}

/**
 * Doc 04 §8: UI scale 100-200%.
 *
 * Implemented as the frame's zoom factor, not CSS. The timeline turns a
 * pointer position into a time with `(clientX - rect.left - HEADER_W) /
 * pxPerSec`; a CSS `zoom` or transform scales the measured part of that and
 * not the constants, so every trim and razor would land in the wrong place.
 * Frame zoom reports both sides in the same units and the maths is untouched.
 *
 * That means it needs Electron. In a browser the same job is done by the
 * browser's own zoom (Ctrl and +/-), which is genuinely the right answer
 * there — `uiScaleAvailable()` lets the UI say so instead of offering a
 * control that does nothing.
 */
export const UI_SCALES = [100, 125, 150, 175, 200] as const;

interface ZoomBridge {
  setZoomFactor?: (factor: number) => void;
}

function zoomBridge(): ZoomBridge | null {
  const sangam = (globalThis as { sangam?: ZoomBridge }).sangam;
  return sangam !== undefined && typeof sangam.setZoomFactor === 'function' ? sangam : null;
}

export function uiScaleAvailable(): boolean {
  return zoomBridge() !== null;
}

export function getUiScale(): number {
  const raw = Number(read(KEYS.uiScale));
  return UI_SCALES.includes(raw as (typeof UI_SCALES)[number]) ? raw : 100;
}

export function setUiScale(percent: number): void {
  write(KEYS.uiScale, String(percent));
  applyUiScale();
  announce();
}

export function applyUiScale(): void {
  const scale = getUiScale();
  const root = globalThis.document?.documentElement;
  if (root !== undefined) root.dataset.uiScale = String(scale);
  zoomBridge()?.setZoomFactor?.(scale / 100);
}


/**
 * The language of the interface itself — distinct from the caption language,
 * which is about the footage. Doc 04 §8 commits to Hindi and Hinglish UI at
 * 1.0; the catalogue lives in i18n.ts.
 *
 * Defaults from the browser/OS locale so a Hindi-locale machine opens in
 * Hindi without anyone hunting through Settings.
 */
export function getUiLanguage(): 'en' | 'hi' | 'hi-Latn' {
  const stored = read(KEYS.uiLanguage);
  if (stored === 'en' || stored === 'hi' || stored === 'hi-Latn') return stored;
  const locale = globalThis.navigator?.language ?? 'en';
  return locale.toLowerCase().startsWith('hi') ? 'hi' : 'en';
}

export function setUiLanguage(lang: 'en' | 'hi' | 'hi-Latn'): void {
  write(KEYS.uiLanguage, lang);
  const root = globalThis.document?.documentElement;
  // Keep <html lang> truthful: screen readers pick pronunciation from it,
  // and Hinglish is Hindi written in Latin script, not English.
  if (root !== undefined) root.lang = lang === 'hi-Latn' ? 'hi-Latn' : lang;
  announce();
}

/** Reflect the stored language onto <html lang> at startup. */
export function applyUiLanguage(): void {
  setUiLanguageAttributeOnly(getUiLanguage());
}

function setUiLanguageAttributeOnly(lang: 'en' | 'hi' | 'hi-Latn'): void {
  const root = globalThis.document?.documentElement;
  if (root !== undefined) root.lang = lang === 'hi-Latn' ? 'hi-Latn' : lang;
}

/**
 * Recent projects — the list the first-run panel offers, and the source of
 * "reopen what I had open last time".
 *
 * PERSON-SCOPED, so it sits here beside the language and UI-scale settings
 * rather than in a project (a project cannot remember the projects you had
 * before it) or in the host (which is one process per launch and is also the
 * thing a second window would share). Doc 02's document rules reserve
 * `.sangam` for the edit itself, and "which folders I have opened" is not part
 * of anyone's edit.
 *
 * What is stored is only a path, a name and a timestamp. WHETHER THE FOLDER
 * STILL EXISTS IS NOT STORED and is never assumed: a browser cannot stat a
 * directory, so the panel asks the host (`probe_project_dirs`) and prunes on
 * the answer. When that check cannot run, the list is shown with the check
 * admitted as missing rather than silently trusted or silently emptied.
 */
export interface RecentProject {
  /** Absolute path, exactly as the HOST resolved it — never as typed. */
  directory: string;
  name: string;
  /** ms since the epoch, when it was last opened here. */
  openedAt: number;
}

/** Enough to choose from, few enough to read at a glance. */
export const MAX_RECENT_PROJECTS = 8;

/**
 * Trailing separators only — no case folding and no `..` resolution.
 *
 * The paths in this list come back from `create_project` / `open_project`,
 * which return what the host resolved, so they are already canonical. Guessing
 * further here (lower-casing for Windows, say) would make the browser's idea
 * of identity differ from the host's, and the host is the one that opens files.
 */
function samePath(a: string, b: string): boolean {
  const trim = (p: string): string => p.replace(/[\\/]+$/, '');
  return trim(a) === trim(b);
}

export function getRecentProjects(): RecentProject[] {
  const raw = read(KEYS.recentProjects);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (e): e is RecentProject =>
          typeof e === 'object' &&
          e !== null &&
          typeof (e as RecentProject).directory === 'string' &&
          (e as RecentProject).directory !== '',
      )
      .map((e) => ({
        directory: e.directory,
        name: typeof e.name === 'string' && e.name !== '' ? e.name : e.directory,
        openedAt: typeof e.openedAt === 'number' && Number.isFinite(e.openedAt) ? e.openedAt : 0,
      }))
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, MAX_RECENT_PROJECTS);
  } catch {
    // A hand-edited or half-written value costs the list, never the app.
    return [];
  }
}

/** Move a project to the front of the list (or add it). Call after it opens. */
export function rememberProject(entry: { directory: string; name: string }): void {
  const rest = getRecentProjects().filter((e) => !samePath(e.directory, entry.directory));
  const next: RecentProject[] = [
    { directory: entry.directory, name: entry.name, openedAt: Date.now() },
    ...rest,
  ].slice(0, MAX_RECENT_PROJECTS);
  write(KEYS.recentProjects, JSON.stringify(next));
  announce();
}

/** Drop one entry — a folder that is gone, or one the user removed by hand. */
export function forgetProject(directory: string): void {
  const next = getRecentProjects().filter((e) => !samePath(e.directory, directory));
  write(KEYS.recentProjects, JSON.stringify(next));
  announce();
}

/**
 * The project to reopen at boot, or null. Just the newest entry — the list is
 * kept in open order, so "last" needs no second piece of state.
 */
export function lastProject(): RecentProject | null {
  return getRecentProjects()[0] ?? null;
}
