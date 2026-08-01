# Packaging — what shipping an installer actually needs

Status: **not built.** This file exists so the work is scoped rather than
discovered late. Everything below has been verified by reading the code, not
by producing an installer — no packaging step has ever run in this repo, and
nothing here should be read as "configured and working".

Today the app runs two ways: `dev:all` (vite + the HTTP host, what everyone
uses) and Electron against `electron/main.cjs`, which is written but has
never been launched — the dev container has no display and electron is
deliberately not a dependency.

## The four things that block an installer

### 1. The host runs from TypeScript source

`electron/main.cjs` loads `src/host/handlers.ts` through the tsx loader, and
`dev-server.ts` runs under `node --experimental-strip-types`. Neither
survives packaging: a shipped app cannot depend on a TS loader being present
or on Node's strip-types staying experimental.

The fix is a build step that emits the host as plain JS (the same `tsc` the
other packages already use), and main.cjs importing the built output when it
exists. The constraint noted at the top of `handlers.ts` — types only, no
enums, no parameter properties — was chosen to keep this cheap, so it should
stay cheap.

### 2. ffmpeg has to ship, under LGPL

Every render path shells out to `ffmpeg` and `ffprobe` on PATH. An installed
app cannot assume either.

The licence guardrail is absolute (Doc 02 §7): the bundled build is **LGPL,
dynamically linked**, never `--enable-gpl` (that is what pulls in x264/x265)
and never `--enable-nonfree`. H.264/HEVC go through OS and hardware codecs;
AV1 is the default where we choose. Software x264/x265 stays an optional
user-fetched download, the HandBrake pattern — which means the app must
handle "the good encoder is not installed" as a normal state, not an error.
`get_export_capabilities` already probes what exists, so the UI half of that
is done.

Shipping ffmpeg also means shipping its licence text and the corresponding
source offer. That is a build-step artifact, not a README line.

### 2b. Fonts ship, and are already here

`assets/fonts/` carries Noto Sans and Noto Sans Devanagari with `OFL.txt`
beside them — 1.7 MB, no licence cost, and the reason text renders on a
machine with no fonts installed. The installer must place them somewhere the
app can find and point `SANGAM_FONT_DIR` at it; the licence text ships with
them.

### 3. Models are downloads, not payload

The Python worker's model weights (Whisper-Hindi2Hinglish, rembg/BiRefNet,
RIFE, Real-ESRGAN) are gigabytes and licence-screened individually. They
download on first use, with size shown before the download starts — the
honesty rule that already governs job estimates applies here too.

Which means the installer needs: a place to put them that survives updates, a
way to see what is installed and delete it, and a first-run path that works
with none of them present. `sangam_ai.doctor` already reports what is
available and why; the setup screen already reads it.

### 4. Signing, or the app is a virus

Unsigned Electron apps get SmartScreen on Windows and refuse to open on
macOS. This costs money and lead time (an EV certificate and an Apple
Developer account), and it is the one item on this list that cannot be
solved by writing code, so it should be started early.

## Not blockers, but decide before 1.0

- **Auto-update.** Electron's updater needs signed builds and a hosting
  target. Until then, "check for updates" that opens a download page is
  honest and costs nothing.
- **Where projects live.** `dev:all` puts one at the repo root. A shipped app
  needs a real default (Documents/Sangam) and a first-run picker.
- **Crash reporting.** Opt-in, or not at all. A local-first editor that
  quietly uploads is a broken promise.

## The order that makes sense

1. Compile the host to JS and prove Electron runs against the built output on
   a real machine.
2. Bundle ffmpeg (LGPL) with its licence text; make missing-encoder paths
   visibly graceful.
3. Model download manager with sizes, progress, and delete.
4. Signing, then installers, then updates.

Steps 1–3 are ordinary engineering and can happen here. Step 4 needs a
purchase and a machine with a display, so it is the one to start in parallel.
