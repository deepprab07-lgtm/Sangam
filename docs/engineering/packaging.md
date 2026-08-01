# Packaging — what shipping an installer needs, and what exists now

Status: **partly built.** Blockers 1–3 below have working machinery in the
repo, verified by running it. Blocker 4 (signing) and the installer itself are
untouched.

The sentence this file used to carry — "no packaging step has ever run in this
repo" — is now **false for the host build and the licence check, and still
true for the installer**: `electron-builder` has never run here, no `.exe` or
`.dmg` has ever been produced, and Electron itself has still never been
launched in this container (there is no display, and electron is deliberately
not a dependency). Nothing below claims otherwise. Where something is
unverified it says so, in the same paragraph as the claim.

Today the app runs three ways:

| | command | host comes from |
|---|---|---|
| dev (everyone) | `pnpm -C apps/desktop dev:all` | TS source, `node --experimental-strip-types` |
| built host | `pnpm -C apps/desktop build:host && pnpm -C apps/desktop start:host` | `dist/host/*.js`, plain JS |
| Electron | `pnpm -C apps/desktop electron` | built output when present, else TS source |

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

**Not done.** Electron has never been launched. `main.cjs`'s flavour picking
is straightforward code with no test behind it, because a test would need
Electron's `app`/`BrowserWindow`. First run on a real machine is the check.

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

## 2b. Fonts ship, and are already here

`assets/fonts/` carries Noto Sans and Noto Sans Devanagari with `OFL.txt`
beside them — 1.7 MB, no licence cost, and the reason text renders on a
machine with no fonts installed. The installer must place them somewhere the
app can find and point `SANGAM_FONT_DIR` at it; the licence text ships with
them. Unchanged by this work.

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

## 4. Signing, or the app is a virus — NOT STARTED

Unsigned Electron apps get SmartScreen on Windows and refuse to open on macOS.
This costs money and lead time (an EV certificate and an Apple Developer
account), and it is the one item on this list that cannot be solved by writing
code, so it should be started early and in parallel.

## The installer itself — NOT STARTED

No `electron-builder` (or Forge, or Tauri) configuration exists. Writing one
that has never run would be worse than nothing: it would read as done. What it
will need, from the work above:

- `extraResources` placing the LGPL ffmpeg bundle at `$resourcesPath/ffmpeg` —
  the resolver already looks there;
- `assets/fonts/` placed and `SANGAM_FONT_DIR` pointed at it;
- `dist/ui` and `dist/host` both packed, with `SANGAM_HOST_FROM` unset so the
  built host is chosen automatically;
- the release pipeline running `pnpm -C apps/desktop check:ffmpeg` (no
  `--any`) before it produces anything, and failing the build on a GPL bundle;
- Electron added as a real dependency, which has never been installed here.

## Not blockers, but decide before 1.0

- **Auto-update.** Electron's updater needs signed builds and a hosting
  target. Until then, "check for updates" that opens a download page is
  honest and costs nothing.
- **Where projects live.** `dev:all` puts one at the repo root. A shipped app
  needs a real default (Documents/Sangam) and a first-run picker.
- **Crash reporting.** Opt-in, or not at all. A local-first editor that
  quietly uploads is a broken promise.

## What is unverified, and why

- **Electron has never launched here.** No display, and electron is not a
  dependency. `main.cjs`'s built-vs-source pick, the IPC bridge and the window
  are unexercised code. First run on a real machine is the check.
- **No installer has ever been produced.** No electron-builder config exists
  to run.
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

1. ~~Compile the host to JS~~ — done; prove Electron runs against the built
   output on a real machine.
2. ~~Resolve and licence-check ffmpeg~~ — done; **produce and verify a real
   LGPL build per platform**, with its licence text and source offer.
3. ~~Model storage, accounting and delete~~ — done; **add the setup-screen UI**
   on top of `list_models` / `delete_model`.
4. Signing, then installers, then updates.
