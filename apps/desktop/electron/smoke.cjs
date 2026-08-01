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

const { access, mkdtemp, rm, writeFile } = require('node:fs/promises');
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

/** Evaluate an expression in the renderer until it is truthy, or give up. */
async function waitFor(win, expression, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await win.webContents.executeJavaScript(expression, true);
    if (last) return last;
    if (Date.now() > deadline) fail('wait', `${what} (last value: ${JSON.stringify(last)})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Click something by its visible text, from inside the renderer.
 *
 * Text rather than a test id because these are the words a person reads, and
 * the harness should fail when they stop being there. The catalogue is
 * English here — Electron's `navigator.language` in CI is en-US and prefs.ts
 * defaults from it — and the check below asserts that rather than assuming it.
 */
function clickByTextJs(selector, text) {
  return `(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((n) => (n.textContent || '').trim().includes(${JSON.stringify(text)}));
    if (!el) return false;
    el.click();
    return true;
  })()`;
}

/**
 * Type into a React-controlled input.
 *
 * Assigning `.value` does not reach React: it installs its own value setter on
 * the element and listens for the native input event, so the component would
 * re-render straight back to its old state. This is the standard escape —
 * call the PROTOTYPE setter, then dispatch the event React is listening for.
 */
function typeIntoJs(selector, value) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;
}

/**
 * @param {import('electron').BrowserWindow} win
 * @param {string} shotPath where to write the PNG of the real window
 */
async function runSmoke(win, shotPath) {
  const checks = [];

  // 0. Start from a true first run. main.cjs already points this process at a
  //    throwaway profile, but that profile survives between runs, and the
  //    checks below depend on there being no remembered projects and no
  //    "setup already seen" flag. Clearing and reloading is what makes the
  //    run repeatable; without it the SECOND smoke would reopen the project
  //    the FIRST one made and never see the panel at all.
  await win.webContents.executeJavaScript('localStorage.clear(); true', true);
  await win.webContents.reload();
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));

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

  // 2b. The MCP switch, which only exists in this shell: the HTTP command API
  //     that Claude Desktop's spawned server proxies onto is started here, so
  //     nothing but a real Electron boot can prove its wiring.
  //
  //     Both branches are checked because both are real states. The launcher
  //     (scripts/smoke-electron.mjs) sets SANGAM_NO_HTTP=1 so the window does
  //     not fight a dev host for port 5175 — which conveniently makes the
  //     locked path the one CI exercises: the switch must report itself
  //     unavailable, NAME the variable that did it, and refuse the change.
  const mcp = await viaRenderer(win, 'get_mcp_status', {});
  if (!mcp || mcp.error) fail('get_mcp_status', JSON.stringify(mcp));
  if (mcp.host !== '127.0.0.1') fail('get_mcp_status', `bound host is ${mcp.host}, not loopback`);
  if (mcp.uiTransport !== 'ipc') {
    fail('get_mcp_status', `uiTransport is "${mcp.uiTransport}" — this window talks over IPC, so the switch is safe here`);
  }
  if (process.env.SANGAM_NO_HTTP === '1') {
    if (mcp.listening !== false) fail('get_mcp_status', 'SANGAM_NO_HTTP=1 but the port is open');
    if (mcp.canToggle !== false) fail('get_mcp_status', 'SANGAM_NO_HTTP=1 but the switch is offered');
    if (!/SANGAM_NO_HTTP/.test(mcp.reason || '')) {
      fail('get_mcp_status', `the refusal does not name the variable: ${mcp.reason}`);
    }
    const refused = await viaRenderer(win, 'set_mcp_enabled', { enabled: true });
    if (!refused || !refused.error || refused.error.code !== 'mcp.toggle_unavailable') {
      fail('set_mcp_enabled', `the lock did not refuse: ${JSON.stringify(refused)}`);
    }
    checks.push('MCP switch locked by SANGAM_NO_HTTP=1, refused with a reason that names it');
  } else {
    if (mcp.listening !== true) fail('get_mcp_status', 'the command API did not start with the shell');
    const off = await viaRenderer(win, 'set_mcp_enabled', { enabled: false });
    if (!off || off.error || off.listening !== false || off.verified !== true) {
      fail('set_mcp_enabled', `off did not take: ${JSON.stringify(off)}`);
    }
    const on = await viaRenderer(win, 'set_mcp_enabled', { enabled: true });
    if (!on || on.error || on.listening !== true) fail('set_mcp_enabled', `on did not take: ${JSON.stringify(on)}`);
    checks.push(`MCP switch closed and reopened ${on.url} (verified by probe)`);
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'sangam-electron-smoke-'));
  const projectDir = path.join(dir, 'project');
  const panelDir = path.join(dir, 'From the panel');
  try {
    // 2c. THE WAY IN. The installed app used to open on a banner reading
    //     "restart it as pnpm -C apps/desktop dev:all" with no alternative:
    //     nothing in the UI called create_project or open_project, and the
    //     only door was SANGAM_PROJECT_DIR, which a Start Menu shortcut
    //     cannot set. Nothing but a real boot can prove that is fixed —
    //     jsdom has no window, no preload and no native dialog.
    //
    //     The launcher deliberately does NOT set SANGAM_PROJECT_DIR, and
    //     main.cjs gives the smoke its own profile, so this is a true first
    //     run: setup dialog, then the first-run panel.
    const shell = await viaRenderer(win, 'get_shell_info', {});
    if (!shell || shell.error) fail('get_shell_info', JSON.stringify(shell));
    if (shell.kind !== 'electron') fail('get_shell_info', `kind is "${shell.kind}", not electron`);
    if (shell.canPickDirectory !== true) fail('get_shell_info', 'the shell does not offer a folder chooser');
    if (typeof shell.suggestedProjectDir !== 'string') {
      fail('get_shell_info', `no suggested project folder: ${JSON.stringify(shell.suggestedProjectDir)}`);
    }
    const hasPicker = await win.webContents.executeJavaScript(
      'typeof window.sangam.pickDirectory === "function"',
      true,
    );
    if (hasPicker !== true) fail('preload', 'window.sangam.pickDirectory is not exposed');
    checks.push(`shell declares itself electron, picker present, suggests ${shell.suggestedProjectDir}`);

    // The Doc 04 §6 setup dialog comes first on a fresh profile. Dismiss it
    // the way a person would, which also proves it renders.
    const dismissed = await win.webContents.executeJavaScript(
      '(() => { const b = document.querySelector(".onboarding-close"); if (!b) return "absent"; b.click(); return "clicked"; })()',
      true,
    );
    checks.push(`first-run setup dialog ${dismissed}`);

    await waitFor(
      win,
      '!!document.querySelector(".firstrun-card")',
      'the first-run panel never appeared with no project open',
    );
    const offers = await win.webContents.executeJavaScript(
      '(document.querySelector(".firstrun-card")?.innerText || "")',
      true,
    );
    // Case-insensitive: `innerText` reports rendered text, and the section
    // headings are upper-cased by CSS (text-transform), not in the catalogue.
    const shown = offers.toLowerCase();
    for (const wanted of ['new project', 'open project', 'recent projects']) {
      if (!shown.includes(wanted)) fail('first-run', `the panel does not offer "${wanted}": ${offers}`);
    }
    if (/pnpm/.test(offers)) fail('first-run', `the desktop app is still naming a build command: ${offers}`);
    // Photograph it. The final screenshot is taken with a project open, so
    // without this one nobody can LOOK at the panel that is the whole point of
    // this check — and "the DOM contains the words" is not the same claim as
    // "a person can see them".
    const panelShot = shotPath.replace(/\.png$/, '-firstrun.png');
    const panelImage = await win.webContents.capturePage();
    if (panelImage.isEmpty()) fail('first-run', 'the panel produced an empty image');
    await writeFile(panelShot, panelImage.toPNG());
    checks.push(`first-run panel offers New / Open / Recent, names no build command → ${panelShot}`);

    // 2d. Create a project FROM THE PANEL — the whole point. The folder is a
    //     typed path in both shells (FirstRun.tsx says why), which is exactly
    //     what makes this drivable: a native modal cannot be clicked from
    //     here, and a flow only reachable through one would be untestable.
    if (!(await win.webContents.executeJavaScript(clickByTextJs('.firstrun-card button', 'New project'), true))) {
      fail('first-run', 'no "New project" button in the panel');
    }
    await waitFor(win, '!!document.querySelector("#firstrun-dir")', 'the new-project form did not open');
    if (!(await win.webContents.executeJavaScript(typeIntoJs('#firstrun-dir', panelDir), true))) {
      fail('first-run', 'could not type the folder path');
    }
    if (!(await win.webContents.executeJavaScript(clickByTextJs('.firstrun-card button', 'Create project'), true))) {
      fail('first-run', 'no "Create project" button');
    }
    await waitFor(win, '!document.querySelector(".firstrun-card")', 'the panel stayed up after Create');

    // On disk, not just in the UI.
    await access(path.join(panelDir, 'project.sangam')).catch(() => {
      fail('first-run', `no project.sangam under ${panelDir} after creating from the panel`);
    });
    const panelSummary = await viaRenderer(win, 'get_summary', {});
    if (!panelSummary || panelSummary.error) fail('first-run', JSON.stringify(panelSummary));
    if (panelSummary.name !== 'From the panel') {
      fail('first-run', `the project is named "${panelSummary.name}", not after its folder`);
    }
    // The wedge preset is the default and it NAMES the format, so the first
    // import cannot reshape the sequence (Sequence.autoConform).
    if (panelSummary.settings.width !== 1080 || panelSummary.settings.height !== 1920) {
      fail(
        'first-run',
        `the default preset produced ${panelSummary.settings.width}x${panelSummary.settings.height}, not 1080x1920`,
      );
    }
    checks.push(`created "${panelSummary.name}" (1080x1920) from the panel → ${panelDir}/project.sangam`);

    // 3. A write command, then a read that must observe it. This is the part
    //    that proves the window and the HTTP command API share ONE handler map
    //    and one session — the thing main.cjs's single flavour pick is for.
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
