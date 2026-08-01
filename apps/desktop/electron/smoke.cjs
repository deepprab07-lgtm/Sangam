/**
 * Headless self-check for the Electron shell.
 *
 * WHY THIS FILE EXISTS. `main.cjs` exits immediately when it is not being run
 * BY Electron, so nothing inside it is reachable from a vitest run — which is
 * why `host-flavour.cjs` was split out and why the rest of the shell (the
 * preload bridge, `ipcMain`, the window, `loadFile`) had no test at all and is
 * listed in docs/engineering/packaging.md as unverified. This closes that: it
 * boots the REAL shell, drives the SAME `window.sangam.invoke` path the UI
 * uses, photographs the actual window, and exits.
 *
 * It is a hook rather than a second entry point on purpose. A parallel
 * `smoke-main.cjs` that set up its own window and handler map would be the
 * two-paths failure Doc 02's one-command-API rule exists to prevent: it could
 * pass while the entry point users actually run was broken.
 *
 *   xvfb-run -a electron electron/main.cjs --no-sandbox   (SANGAM_SMOKE set)
 *
 * Driven by `scripts/smoke-electron.mjs`, which is what CI and humans call.
 */

'use strict';

const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

/**
 * Run one command through the renderer's own bridge — NOT through the handler
 * map in this process. Going the long way round is the entire point: it
 * exercises contextIsolation, preload.cjs, the 'sangam:invoke' channel and the
 * JSON round trip, which is precisely the code a unit test cannot see.
 */
async function viaRenderer(win, cmd, args) {
  return win.webContents.executeJavaScript(
    `window.sangam.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`,
    true,
  );
}

function fail(step, detail) {
  throw new Error(`${step}: ${detail}`);
}

/**
 * @param {import('electron').BrowserWindow} win
 * @param {string} shotPath where to write the PNG of the real window
 */
async function runSmoke(win, shotPath) {
  const checks = [];

  // 1. The preload bridge exists at all. A renderer with no window.sangam
  //    means contextIsolation or the preload path is wrong, and every other
  //    check below would fail with a confusing message instead of this one.
  const bridge = await win.webContents.executeJavaScript(
    'typeof window.sangam === "object" && typeof window.sangam.invoke === "function"',
    true,
  );
  if (bridge !== true) fail('preload', 'window.sangam.invoke is not exposed to the renderer');
  checks.push('preload bridge exposed');

  // 2. A read command over IPC.
  const health = await viaRenderer(win, 'check_health', {});
  if (!health || health.error) fail('check_health', JSON.stringify(health));
  if (typeof health.node !== 'string') fail('check_health', 'no node version in the reply');
  checks.push(`check_health over IPC (ffmpeg: ${health.ffmpeg})`);

  // 3. A write command, then a read that must observe it. This is the part
  //    that proves the window and the HTTP command API share ONE handler map
  //    and one session — the thing main.cjs's single flavour pick is for.
  const dir = await mkdtemp(path.join(tmpdir(), 'sangam-electron-smoke-'));
  const projectDir = path.join(dir, 'project');
  try {
    const created = await viaRenderer(win, 'create_project', {
      directory: projectDir,
      name: 'Electron Smoke',
      width: 640,
      height: 360,
      fps: 30,
    });
    if (!created || created.error) fail('create_project', JSON.stringify(created));
    checks.push(`create_project over IPC (${created.projectId})`);

    const added = await viaRenderer(win, 'apply_edits', {
      ops: [{ op: 'add_track', kind: 'video' }],
      description: 'electron smoke',
    });
    if (!added || added.error || added.ok !== true) fail('apply_edits', JSON.stringify(added));

    const summary = await viaRenderer(win, 'get_summary', {});
    if (!summary || summary.error) fail('get_summary', JSON.stringify(summary));
    if (summary.name !== 'Electron Smoke') fail('get_summary', `name is ${summary.name}`);
    if (!Array.isArray(summary.tracks) || summary.tracks.length !== 1) {
      fail('get_summary', 'the track written over IPC is not in the summary');
    }
    checks.push('apply_edits → get_summary agree (one session behind the bridge)');

    // 4. The UI actually mounted. Everything above can pass with a window
    //    that renders nothing — and did: the first run of this smoke found
    //    that the packaged UI was a blank slab of #0E0F12 because vite emitted
    //    absolute asset URLs and `loadFile` serves over file://. So ask the
    //    renderer whether React put anything in the DOM.
    const mounted = await win.webContents.executeJavaScript(
      '({ children: document.getElementById("root")?.childElementCount ?? -1,' +
        '  text: (document.body.innerText || "").trim().length })',
      true,
    );
    if (mounted.children <= 0) {
      fail('render', `#root has ${mounted.children} children — the UI bundle did not run`);
    }
    if (mounted.text < 20) fail('render', `the window shows ${mounted.text} characters of text`);
    checks.push(`UI mounted (#root has ${mounted.children} children, ${mounted.text} chars of text)`);

    // 4b. The bundled Devanagari face resolves over file://.
    //
    //     This is the one thing that can only break HERE. Under the dev server
    //     any URL shape works, so a `/fonts/...` or a stale hash would look
    //     perfect in `pnpm dev` and hand the Hindi UI a system fallback (or
    //     tofu) in the shipped app. Loading it on demand is also what proves
    //     the `unicode-range` guard is doing its job: the face is deliberately
    //     NOT fetched until something Devanagari needs it.
    const font = await win.webContents.executeJavaScript(
      'document.fonts.load(\'13px "Noto Sans Devanagari"\', "\\u0928")' +
        '.then((f) => ({ loaded: f.length, ok: document.fonts.check(\'13px "Noto Sans Devanagari"\') }))',
      true,
    );
    if (font.loaded < 1) {
      fail('fonts', 'Noto Sans Devanagari did not load over file:// — the Hindi UI has no font');
    }
    checks.push(`Devanagari UI face loads over file:// (${font.loaded} face(s))`);

    // 5. And it PAINTED, which is a separate question from "the DOM exists":
    //    a stylesheet that failed to load leaves a mounted tree drawing
    //    nothing. Count distinct colours in the raw bitmap — a blank window is
    //    one colour, a real editor chrome is hundreds.
    const image = await win.webContents.capturePage();
    if (image.isEmpty()) fail('capturePage', 'the window produced an empty image');
    const bitmap = image.toBitmap(); // BGRA, 4 bytes per pixel
    const colours = new Set();
    for (let i = 0; i + 3 < bitmap.length && colours.size <= 64; i += 4 * 97) {
      colours.add((bitmap[i] << 16) | (bitmap[i + 1] << 8) | bitmap[i + 2]);
    }
    if (colours.size < 8) {
      fail('capturePage', `the window is ${colours.size} colour(s) — it is not painting`);
    }
    const png = image.toPNG();
    await writeFile(shotPath, png);
    const size = image.getSize();
    checks.push(
      `window painted ${size.width}x${size.height}, ${colours.size}+ distinct colours, ` +
        `${png.length} byte PNG → ${shotPath}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  return checks;
}

module.exports = { runSmoke };
