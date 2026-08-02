# Packaging — what shipping an installer needs, and what exists now

Status: **built and running on Linux; unsigned, and unbuilt on Windows and
macOS.** Blockers 1–3 have working machinery verified by running it. The
Electron shell now launches, and `electron-builder` produces an app that
starts, loads its host out of the asar and paints its UI. Blocker 4 (signing)
is still untouched, and it is the one that cannot be solved by writing code.

Two sentences this file used to carry are now false, and are corrected rather
than quietly deleted:

- *"Electron itself has never been launched in this container."* It has.
  `pnpm -C apps/desktop smoke:electron` boots the real shell under `xvfb`,
  drives `window.sangam.invoke` and photographs the window.
- *"No installer has ever been produced."* `pnpm -C apps/desktop package`
  produced `release/Sangam-0.0.1-linux-x64.tar.gz` (102 MB) and
  `release/linux-unpacked/` (279 MB), and the unpacked app passes the same
  smoke checks as the dev tree.

Still true, and stated where each claim is made below: **no Windows or macOS
artifact has been produced** (each needs its own runner), **nothing is
signed**, and **no real LGPL ffmpeg build has been bundled**.

Today the app runs four ways:

| | command | host comes from |
|---|---|---|
| dev (everyone) | `pnpm -C apps/desktop dev:all` | TS source, `node --experimental-strip-types` |
| built host | `pnpm -C apps/desktop build:host && pnpm -C apps/desktop start:host` | `dist/host/*.js`, plain JS |
| Electron | `pnpm -C apps/desktop electron` | built output when present, else TS source |
| packaged | `release/linux-unpacked/sangam` | `app.asar/dist/host/*.js` |

---

## 1. The host compiles to plain JS — DONE

**What exists.** `apps/desktop/tsconfig.host.json` compiles `src/host` +
`src/shared` to `dist/host/*.js` and `dist/shared/*.js`, beside (never inside)
the vite bundle in `dist/ui`. `pnpm -C apps/desktop build:host` runs it; the
package's `build` script runs it first, so an ordinary `pnpm -r build`
produces a shippable host.

The trick that keeps it cheap is `rewriteRelativeImportExtensions`: the source
keeps writing `./ai-jobs.ts` — which is what `node
--experimental-strip-types` requires — and tsc rewrites those specifiers to
`.js` on the way out. That is why the constraint at the top of `handlers.ts`
(types only, no enums, no namespaces, no parameter properties) is worth
keeping: with it, shipping the host is one `tsc` invocation and nothing else.
`pnpm -C apps/desktop typecheck` now runs **both** configs, so a change that
compiles under the UI's `bundler` resolution but not under the host's
`NodeNext` fails immediately rather than at package time.

`electron/main.cjs` picks a flavour **once** per run and uses it for both
`handlers` and `dev-server` — loading one from `dist` and the other from `src`
would give the MCP live proxy a different handler map than the window, which
is exactly the two-paths failure Doc 02's one-command-API rule exists to
prevent. Built output wins whenever it exists; `SANGAM_HOST_FROM=built|source`
forces a choice, and forcing `built` with nothing built is a hard error rather
than a silent fall back to a loader a packaged app will not have.

**Verified, by running it.** `apps/desktop/scripts/smoke-built-host.mjs`
spawns `dist/host/dev-server.js` with **`--no-experimental-strip-types`** —
which makes loading any `.ts` file a hard error — and drives the real HTTP
command API: `create_project` → `import_media` (a real clip, through ffprobe)
→ `apply_edits` → `get_frame`, checking the PNG magic and size. It is a CI job
(`packaging`), and `pnpm -C apps/desktop smoke:host` runs it locally.

In this container the script passed end to end: the built host booted under
`--no-experimental-strip-types`, imported a real clip, and returned a 7 309
byte PNG at 1.0 s that was inspected by eye. It also passed in the harder
configuration — ffmpeg removed from `PATH` entirely and served only from
`apps/desktop/vendor/ffmpeg` — which exercises blockers 1 and 2 together.

**Now verified.** `main.cjs`'s flavour picking used to have no test behind it
because a test needs Electron's `app`/`BrowserWindow`. It has one now — see
"The Electron shell runs" below — and the packaged app prints
`host loaded from …/app.asar/dist/host`, which is the built flavour being
picked and imported from inside an archive.

## 2. ffmpeg resolves, and its licence is checked against the binary — DONE

**What exists.** `apps/desktop/src/host/ffmpeg-runtime.ts`.

`resolveFfmpegRuntime()` finds `ffmpeg` and `ffprobe` in a documented order:

| Order | Where | For |
|---|---|---|
| 1 | `$SANGAM_FFMPEG` / `$SANGAM_FFPROBE` | pinning one build by hand |
| 2 | `$SANGAM_FFMPEG_DIR` | CI, portable installs |
| 3 | `$resourcesPath/ffmpeg` | the packaged Electron app (`extraResources`) |
| 4 | `apps/desktop/vendor/ffmpeg` | repo checkout / unpacked build |
| 5 | `PATH` | development |

A directory counts as a bundle only when **both** binaries are there: a
half-bundle silently falling back to PATH for `ffprobe` would mean imports and
renders came from two different ffmpeg builds.

### What the bundled build must be configured with

- **NEVER `--enable-gpl` or `--enable-nonfree`** (the licence guardrail — x264
  and x265 are the reason). Checked at boot against the binary's own banner.
- **`--enable-libzimg`**, which is new and load-bearing. It provides the
  `zscale` filter, and `zscale` is the whole of colour management: working and
  delivery space, and the transforms that decode a log or HDR source. zimg is
  **permissively licensed**, so this does not touch the GPL guardrail.
  Without it the app still runs — `probeColorCaps()` notices, colour degrades
  to the identity path, and every export names the missing build flag — but a
  shipped bundle that omits it ships a product with no colour management and a
  warning nobody reads. `docs/engineering/color.md` has the detail.

`applyFfmpegRuntime()` runs once at boot in both shells and does two things.
It sets `SANGAM_FFMPEG`/`SANGAM_FFPROBE` to absolute paths, and it **prepends
the bundle directory to `PATH`**.

The first is the load-bearing one. Every TypeScript spawn — the renderer, the
prober, colour match, the MCP server's helpers, the host's thumbnailer — goes
through `ffmpegBin()` / `ffprobeBin()` in `engine/src/render/bin.ts`, which
read those two variables at **call** time (never captured in a module
constant: tests point them at a stub, and the host may resolve its runtime
after the module is imported). Resolution is therefore explicit, and a caller
cannot end up on a different build from the one this file reported.

The `PATH` prepend remains for the one consumer that cannot read our helper:
the Python ai-worker, which we spawn as a child process and which has its own
idea of where ffmpeg lives. It is also the fallback for anything spawned
before resolution finishes. It is idempotent, so the Electron shell and the
HTTP server calling it in turn is harmless.

**The licence rule is enforced against the binary, not a build recipe.**
`inspectFfmpeg()` runs `-version` and reads the `configuration:` line ffmpeg
prints about itself; `classifyConfiguration()` maps it to
`lgpl | gpl | nonfree | unknown`. `--enable-gpl` (which pulls in x264/x265 and
relicenses the whole binary) and `--enable-nonfree` (undistributable) both
disqualify a build from being bundled. `--enable-version3` **on its own is
LGPLv3, not GPL**, and is allowed — rejecting it would throw away a perfectly
shippable build.

`apps/desktop/scripts/check-ffmpeg-bundle.mjs` is the release gate. Run
without arguments it fails unless there is a bundled build that is LGPL and
has licence text beside it; `--any` reports what resolved without gating,
which is what CI runs (a distro ffmpeg on a runner is a GPL build, and that is
fine to develop against — it is only *bundling* that is forbidden).

**Missing is a normal state, everywhere.** Nothing here throws because ffmpeg
is absent. `get_export_capabilities` now returns an `ffmpeg` block —
`present`, `source`, `path`, `version`, `license`, `summary`, `reason` —
alongside the encoder booleans, so a UI can say "the good encoder is not
installed" (or "ffmpeg is not installed") instead of showing four unexplained
noes. The field is additive; the Export workspace, which reads only
`encoders`, is unaffected.

**Verified, by running it.** With a stand-in bundle (two shell scripts that
report a chosen `configuration:` line and delegate the real work) placed
outside the repo and `PATH` emptied of everything else:

- the host logged `ffmpeg 7.1-lgpl-bundle from bundled (…), LGPL`;
- `import_media` succeeded — which is `engine/src/probe.ts` spawning the bare
  name `ffprobe`, so the PATH prepend really does reach other packages;
- `get_export_capabilities` reported `source: "bundle"`, the bundle's version,
  and `license: "lgpl"`;
- the checker passed on that bundle and **failed on the container's own
  ffmpeg** (`--enable-gpl --enable-libx264 --enable-libx265`) with
  "NOT SHIPPABLE … Doc 02 §7 forbids shipping it".

23 unit tests in `apps/desktop/test/packaging.test.ts` cover resolution order,
the half-bundle refusal, the GPL/nonfree/version3 classification, the missing
case, and the PATH prepend (including that applying twice does not stack).
Writing them found a real bug: `runsOnPath` was not passing the caller's `env`
to the child, so a resolution asked about one environment answered about
another.

**Not done — and this is the remaining cost.** No ffmpeg binary is in this
repo. `apps/desktop/vendor/ffmpeg/README.md` says exactly what goes there,
what must ship beside it (the LGPL text and the **written offer for the
corresponding source**, plus the configure line used), and how to verify it.
Producing and verifying that build per platform is a release task, not a code
task. `.gitignore` keeps binaries out of git and the README in.

## 2b. Fonts ship, and now resolve in a packaged app — DONE

`assets/fonts/` carries Noto Sans and Noto Sans Devanagari with `OFL.txt`
beside them — 1.7 MB, no licence cost, and the reason text renders on a
machine with no fonts installed.

`engine/src/render/fonts.ts` finds that directory by walking up three levels
from its own compiled location. That is right in a checkout and **wrong the
moment the engine is packed**, where the same walk lands on
`app.asar/node_modules/@sangam/assets/fonts`. The resolver always documented
the escape hatch (`SANGAM_FONT_DIR`); `src/host/fonts-runtime.ts` is the piece
that sets it, resolved once at boot beside `applyFfmpegRuntime()` and
`applyModelEnv()` and for the same reason — an env var is the only channel the
engine, the host and the Python worker already share.

Order: `SANGAM_FONT_DIR` if the user set it (someone who pointed it at their
own collection meant it) → `$resourcesPath/fonts` (where `extraResources`
writes them, OUTSIDE the asar because ffmpeg opens the file by path and cannot
read an archive) → the repo's `assets/fonts`. **Missing is a normal state**: the
resolver falls back to a system face and reports the substitution, so the
runtime says so at boot rather than letting an export discover it.

Verified in the packaged app, which printed
`fonts from resources (…/release/linux-unpacked/resources/fonts)`. Five unit
tests in `apps/desktop/test/fonts-runtime.test.ts` cover the order, the
idempotence and the missing case.

## 2c. The Python ai-worker ships, and now resolves — DONE

Found on a real Windows install, in the app's own words:

```
the Python ai-worker is not installed
(no E:\001\Sangam\resources\app.asar\node_modules\@sangam\ai-worker\src)
```

**Two bugs in one line.** The path was computed at MODULE LOAD by walking up
from `import.meta.url` (`mcp/src/transcribe.ts`, and a second copy in
`apps/desktop/src/host/handlers.ts`) — correct in a checkout, and inside the
asar once packed. And the worker was **not being shipped at all**, so even a
correct path would have found nothing. Transcription is the wedge; it was
unreachable on every installed copy, whether or not the user had run `pip`.

Fixed the same way as the fonts, one layer at a time:

- `aiWorkerSrc()` / `pythonBin()` replace the two module-scope constants and
  are read at CALL time — the `engine/src/render/bin.ts` lesson. A constant
  also froze the answer before the shell had a chance to publish anything.
- `apps/desktop/src/host/ai-worker-runtime.ts` resolves once at boot:
  `SANGAM_AI_WORKER` if set → `$resourcesPath/ai-worker/src` → the repo. The
  **existence check is the point**: `process.resourcesPath` is also set under
  a dev Electron run, where it points into `node_modules/electron/dist/
  resources` and holds no worker, so guessing from it would have fixed the
  installed app by breaking every developer's. It probes for
  `sangam_ai/__init__.py`, not the directory, so a partial copy fails at boot
  (one printed line) instead of at the first transcription (a job error).
- `electron-builder.yml` ships `ai-worker/src` in `extraResources`, outside
  the asar because Python reads `.py` files off the filesystem.
- `mcp/scripts/build-mcpb.mjs` packs the same tree into the `.mcpb`, and
  `mcp/bin/sangam-mcp.js` publishes `SANGAM_AI_WORKER` when it finds it —
  otherwise a STANDALONE Claude Desktop install has no transcription either.

**Source, not a frozen binary.** PyInstaller would mean a second ~100 MB
interpreter per platform to run modules that are stdlib-only until a model
backend is installed, and would break the upgrade from mock to real. The trade
is that these `.py` files are readable in an installed copy.

`pyproject.toml` ships beside `src/` for exactly that upgrade: the app told
people to run `pip install "sangam-ai-worker[asr]"`, and **that package is not
on PyPI and never was** — the one instruction for turning a mock backend into a
real model could not be followed by anybody. `models.ts` now composes the line
at listing time from the ai-worker directory that was actually resolved
(`installCommand`), so it reads `pip install "…/resources/ai-worker[asr]"` — a
directory that exists, with the extras declared in it. When nothing resolved it
says `<the ai-worker directory>` rather than inventing a path.

**Absent stays a supported state.** Every AI command already returns a
structured "not installed" error, and the launcher checks before pointing
PYTHONPATH anywhere. What changed is that `check_health` now returns
`aiWorkerPath` beside the boolean, and the setup screen names it: "could not
run the Python worker at &lt;path&gt; — install Python 3 and reopen Sangam". The
old line read "run: python -m pip install -e ai-worker", which names a repo
an installed copy does not have. **A boolean cannot be diagnosed** — the only
reason anyone saw the asar path at all was an MCP error message.

Verified: `smoke:packaged` prints `ai-worker from resources
(…/release/linux-unpacked/resources/ai-worker/src)`, the packed `.mcpb`
extracts and `import sangam_ai.transcribe` succeeds from the extracted tree,
and four cases in `apps/desktop/test/packaging.test.ts` cover the order, the
empty-directory refusal and the repo fallback.

## 3d. One Sangam per profile — DONE

Also found on the real install: Settings reported `mcp.port_in_use` and the
MCP server ended up on 5176, which is not the port the `.mcpb` manifest tells
Claude Desktop to use. The cause was a second launch — and a second launch was
not a second window, it was a second ENGINE, with its own `ProjectSession` over
the same files on disk, racing the first for 127.0.0.1:5175. The port clash was
the visible half; two engines writing one `project.sangam` is the other one.

`app.requestSingleInstanceLock()` in `electron/main.cjs`, before `whenReady` so
the loser quits before it loads a host, opens a project or binds a port. The
lock is keyed on the userData directory, which is why `SANGAM_USER_DATA` exists
— it is what lets an isolated check have its own. `SANGAM_ALLOW_MULTIPLE=1`
opts out for the one legitimate case, a dev build beside an installed one; an
environment variable rather than a setting because no command in the API can
write the environment.

What the running instance does is a pure function
(`electron/single-instance.cjs`): raise the window always, and say something
only when the second launch named a DIFFERENT project than the one open.
Silent for a double-clicked shortcut; explicit — both paths, and "nothing was
changed" — when the launch wanted something else. It deliberately does not
switch projects: that would be a mutation nobody asked for, on top of whatever
is being edited.

**Proven between two real processes**, which is the only place the mechanism
exists: `pnpm -C apps/desktop smoke:single-instance` starts a shell, launches a
second one with `SANGAM_SECOND_INSTANCE_PROBE=1`, and checks that the probe was
refused and exited 0, that the FIRST shell logged the notice naming both
projects, and that the first shell is **still running** (getting that wrong
means the winner quits itself). Run with `SANGAM_ALLOW_MULTIPLE=1` it fails, so
the check is not vacuous.

## 3. Model storage: where, what, how big, and delete — DONE (no UI)

**What exists.** `apps/desktop/src/host/models.ts`, plus `list_models` and
`delete_model` on the command API.

**Deliberately not a downloader.** Every model here is fetched by the library
that consumes it — faster-whisper and Kokoro through `huggingface_hub`, rembg
through its own fetcher, torch through `TORCH_HOME`. A second downloader would
either fight those caches or duplicate them, and a duplicate cache is how a
user ends up with two copies of a 3 GB model and no idea which one is live. So
this module owns the two things the libraries do not:

- **Where.** One root, outside the application directory:
  `%LOCALAPPDATA%\Sangam\models` on Windows (Local, not Roaming — a domain
  profile must not try to sync gigabytes), `~/Library/Application
  Support/Sangam/models` on macOS, `$XDG_DATA_HOME/sangam/models` on Linux.
  `SANGAM_MODELS_DIR` overrides. `applyModelEnv()` runs at boot beside
  `applyFfmpegRuntime()` and points `HF_HOME`, `HF_HUB_CACHE`, `U2NET_HOME`
  and `TORCH_HOME` inside it — only variables a library we actually use reads,
  because setting a decorative one would make "delete removes everything"
  quietly false. A variable the user already set is left alone: someone who
  pointed `HF_HOME` at a big drive meant it. **That root outside the app
  directory is what makes weights survive an update** — an installer replaces
  the app folder and must not take 5 GB of downloads with it.
- **Accounting.** `list_models` reports every registry entry with its purpose,
  licence, provider, the pip extra it needs, whether it is installed, real
  bytes on disk (walked, never estimated), the absolute paths it occupies, and
  which other entries share those paths — computed from the registry, so it
  cannot go stale. Several models land in one `hf/hub` cache, so deleting one
  takes the others; the report says so instead of surprising you.

**Sizes, honestly.** `approxBytes` is `null` wherever this repo genuinely does
not know the number, and `sizeLabel` then says so in words — "several GB — the
exact size is not known until the model repo is queried, and the CTranslate2
conversion faster-whisper needs changes it again". Where a size is known it
carries `sizeSource` naming the file that states it
(`rembg_bg.py` for BiRefNet's ~900 MB and u2netp's ~4 MB), so a wrong number
is traceable rather than invented. A test enforces the rule: a number requires
a source; no number requires words. The two Phase-2 entries (RIFE,
Real-ESRGAN) say plainly that they are not downloadable yet because the GPU
inference path is not wired.

**First run works with none of them.** Every ai-worker module has a mock
backend and reports which one it used, so import, timeline, colour and export
are unaffected by an empty models root. `list_models` calls that state
`empty: true` with a sentence saying nothing is blocked — not an error, not a
warning.

**Verified, by running it.** `node apps/desktop/scripts/models-cli.mjs
list|path|env|delete <id>` drives the same module the host serves, so the
manager is checkable without a window. In this container: an empty root listed
six entries with sizes and licences and the first-run note; 5 MB of stand-in
weights in `rembg/` and 1.2 MB in `hf/hub/` were detected as installed with
the shared cache counted once in the total; `delete matte-birefnet` removed
the directory and reported "5 MB freed"; an unknown id named the six that
exist. Over the real HTTP command API, `list_models` and `delete_model`
answered with no project open, and `delete_model bogus` returned the coded
`model.unknown` envelope.

**Not done.** There is **no UI**. The Onboarding/setup screen already reads
`ai_doctor`; a models section next to it — list, size before download, delete —
is a panel change, and the UI panels are owned elsewhere. The command surface
it needs is finished and typed in `src/shared/commands.ts`. There is also no
progress reporting for a download in flight, because nothing here downloads;
when a job pulls weights the honest signal is the ai-worker's own progress
stream plus the size stated up front.

Neither `list_models` nor `delete_model` is an MCP tool. They are machine
state, not project state, and Doc 02's tool budget is already at 39/34 — the
same reasoning that kept `get_waveform` and `create_template` UI-only.

## 3b. The Electron shell runs, and there is a check that proves it — DONE

**What exists.** `electron/smoke.cjs` + `apps/desktop/scripts/smoke-electron.mjs`.

Everything in `main.cjs` needs Electron's `app`/`BrowserWindow` to exist, so
`main.cjs` exits immediately when it is not being run BY Electron — which is
exactly why `host-flavour.cjs` was split out, and why the rest of the shell
(the preload bridge, `ipcMain`, the window, `loadFile`) had no test at all.

The checks are a **hook inside `main.cjs`**, not a second entry point. A
parallel `smoke-main.cjs` that built its own window and handler map could pass
while the entry point users actually run was broken — the two-paths failure
Doc 02's one-command-API rule exists to prevent. It also means the same checks
run against the packaged binary, which has no scripts, only the app.

What it checks, in order, and why each one is separate:

1. `window.sangam.invoke` exists — otherwise every failure below reports the
   wrong cause.
2. `check_health` **through the renderer's own bridge**, not through the
   handler map in the main process. Going the long way round is the point: it
   exercises `contextIsolation`, `preload.cjs`, the `sangam:invoke` channel
   and the JSON round trip.
3. `create_project` → `apply_edits` → `get_summary`, all over IPC, with the
   read observing the write. That is the window and the HTTP command API
   sharing ONE session, which is what the single flavour pick is for.
4. **The UI mounted** — `#root` has children and the body has text.
5. **The window painted** — distinct colours counted in the raw bitmap, and a
   PNG written so a human can look at it. Separate from (4) because a
   stylesheet that failed to load leaves a mounted tree drawing nothing.

`pnpm -C apps/desktop smoke:electron` runs it on the dev tree,
`smoke:packaged` on `release/linux-unpacked/`. Both are CI jobs
(`installer`), and both upload their screenshot.

**It found a real bug on its first run.** Every check up to (3) passed, the IPC
bridge answered, and the window was a blank slab of `#0E0F12`. Cause: vite
emits **absolute** asset URLs by default (`/assets/index-xxxx.js`), and
Electron loads the built UI with `loadFile`, i.e. over `file://`, where that
resolves to `file:///assets/…` — off the filesystem root. `base: './'` in
`vite.config.ts` fixes it, and costs nothing in dev because the dev server
serves from `/` either way. **This would have shipped as a blank window**, and
no unit test in this repo could have caught it.

The second finding was in the harness rather than the app: `xvfb-run` folds
the command's stderr into stdout, so a runner that reads only `child.stderr`
sees nothing and calls a passing smoke a failure. It reads both now — and uses
`process.exitCode` rather than `process.exit`, because writing to a pipe is
asynchronous and `process.exit` throws away the diagnostic dump exactly when
it is needed.

**Container caveats, so nobody mistakes them for breakage.** Chromium prints
`Failed to connect to the bus` and `Exiting GPU process due to errors during
initialization` where there is no dbus and no GPU; both are noise. Running as
root additionally needs `--no-sandbox`, which the script adds only when
`getuid() === 0` — dropping the sandbox unconditionally would weaken every
developer's run to suit CI.

## 3c. The installer — BUILT ON LINUX

**What exists.** `apps/desktop/electron-builder.yml`, and `electron` +
`electron-builder` as real devDependencies.

`pnpm -C apps/desktop package:dir` writes `release/linux-unpacked/`;
`package` also produces `release/Sangam-0.0.1-linux-x64.tar.gz`. Both have
been run here, and the unpacked app passes `smoke:packaged`.

The decisions in the file:

- **`files` is an allow-list**, not the default catch-all. The default sweeps
  `src/`, `test/` and every tsconfig into the asar — bloat, and the
  TypeScript sources of a closed app shipped to every user.
- **React, ReactDOM and lucide-react moved to `devDependencies`.** They are
  renderer libraries that vite has already bundled into `dist/ui`; leaving
  them in `dependencies` made electron-builder pack a second copy. The asar
  went from **41 MB to 15 MB**, 20 MB of which was lucide-react's per-icon
  ES modules. The main process imports none of them, so devDependencies is
  the honest classification, not a trick.
- **`extraResources` for fonts and ffmpeg, outside the asar**, because both
  are opened by *path* by a process that cannot read an archive: ffmpeg is a
  child process, and the fonts are handed to its `drawtext` filter.
  `vendor/ffmpeg` is git-ignored and empty in a checkout, so a normal build
  simply omits it; the release pipeline puts a verified LGPL build there and
  `pnpm check:ffmpeg` (no `--any`) fails the build if it is missing or GPL.
- **`artifactName` is set** because the default is `${name}`, which here is
  the *scoped* package name — the first archive landed at
  `release/@sangam/desktop-0.0.1.tar.gz`, inside a directory named after the
  npm scope. Same reason `linux.executableName: sangam` exists: without it the
  binary is called `@sangamdesktop`.
- **AppImage and deb are deliberately not in the default target list.** Both
  make electron-builder download extra tooling at build time, turning an
  offline build into a network failure. They belong in the release pipeline,
  where the download is expected.

**Not done, and each is a runner or a purchase, not code.** No Windows
(`nsis`) or macOS (`dmg`) artifact has been produced — those target blocks are
written from the documented option set, not from a green build. Nothing is
signed. No real LGPL ffmpeg has been bundled, so the shipped app currently
finds ffmpeg on `PATH` like a developer's does.

## 4. Signing, or the app is a virus — NOT STARTED

Unsigned Electron apps get SmartScreen on Windows and refuse to open on macOS.
This costs money and lead time (an EV certificate and an Apple Developer
account), and it is the one item on this list that cannot be solved by writing
code, so it should be started early and in parallel.

## The installer itself — see §3c

Built on Linux, verified by running the packed app. The four items this
section used to list as prerequisites are all done: `extraResources` places
the ffmpeg bundle where the resolver looks, `assets/fonts` is placed and
`SANGAM_FONT_DIR` is pointed at it by `fonts-runtime.ts`, `dist/ui` and
`dist/host` are both packed with `SANGAM_HOST_FROM` unset, and Electron is a
real dependency. The fifth — the release pipeline gating on
`pnpm -C apps/desktop check:ffmpeg` without `--any` — is a pipeline that does
not exist yet, because there is nothing to sign or publish.

## Not blockers, but decide before 1.0

- **Auto-update.** Electron's updater needs signed builds and a hosting
  target. Until then, "check for updates" that opens a download page is
  honest and costs nothing.
- **Where projects live.** `dev:all` puts one at the repo root. A shipped app
  needs a real default (Documents/Sangam) and a first-run picker.
- **Crash reporting.** Opt-in, or not at all. A local-first editor that
  quietly uploads is a broken promise.

## What is unverified, and why

- **No Windows or macOS artifact has been produced.** Each needs its own
  runner. The `win`/`mac` blocks in `electron-builder.yml` are written from
  the documented option set and have never been executed.
- **Nothing is signed**, so the Windows build gets SmartScreen and the macOS
  build will not open.
- **The app has only run headless**, under `xvfb` with the GPU process
  failing to start. Menus, native dialogs, window chrome, HiDPI and
  hardware-accelerated video decode are all unexercised. First run on a real
  desktop is still the check for those — including the second-instance
  DIALOG, whose text is unit-tested but which has never been on a screen.
- **No real LGPL ffmpeg has been resolved.** The bundle path was proven with a
  stand-in: two shell scripts reporting a chosen `configuration:` line and
  delegating to the system binary. That exercises resolution, classification,
  the PATH prepend and the licence gate exactly; it does not prove a real
  several-hundred-MB LGPL build decodes anything, which needs the build.
- **No model has actually been downloaded.** Detection, accounting and
  deletion were tested against stand-in files. The sizes marked `null` are
  null precisely because nobody has measured them here.
- **The models UI does not exist**, so "see what is installed and delete it"
  is currently a command and a CLI, not a screen.

## The order that still makes sense

1. ~~Compile the host to JS~~ — done, and proven from inside an asar.
2. ~~Prove Electron runs against the built output~~ — done headless; **run it
   on a real Windows and macOS desktop**, where the window chrome, menus and
   native dialogs are exercised for the first time.
3. ~~Resolve and licence-check ffmpeg~~ — done; **produce and verify a real
   LGPL build per platform**, with its licence text and source offer.
4. ~~Model storage, accounting and delete~~ — done; **add the setup-screen UI**
   on top of `list_models` / `delete_model`.
5. ~~An electron-builder config that has actually run~~ — done on Linux;
   **produce the Windows and macOS artifacts** on their own runners.
6. Signing, then published installers, then updates.
