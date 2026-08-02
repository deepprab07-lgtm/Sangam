# Getting started

Everything you need to run Sangam on your own machine, plus fixes for the
problems people actually hit (each one here has bitten a real setup).

## 1. Prerequisites

| Need | Why | Check it |
|---|---|---|
| **Node 22+** | the app, engine and MCP server | `node --version` |
| **pnpm 10+** | workspace package manager | `npm i -g pnpm` then `pnpm --version` |
| **ffmpeg + ffprobe on PATH** | all rendering and export | `ffmpeg -version` |
| **ffmpeg built with libzimg** | colour management (`zscale`) | see below — the check differs by shell |
| **Python 3.10+** (optional) | AI features (captions, background removal…) | `python --version` |

Checking for `zscale`:

```bash
ffmpeg -filters | grep zscale            # macOS / Linux
```
```powershell
ffmpeg -filters | Select-String zscale   # Windows PowerShell — there is no grep
```

**libzimg is usually already there** — Homebrew, Debian/Ubuntu and the common
Windows builds (gyan.dev, BtbN) all ship it. If `zscale` is missing, the app
still runs: colour management degrades to no transform at all and every export
says so by name, rather than rendering your project in the wrong space
silently. `docs/engineering/color.md` has the detail. zimg is permissively
licensed, so it does not affect the no-GPL rule for a shipped build.

**Node 22 is a hard floor, not a preference.** The engine host runs TypeScript
directly in development via `--experimental-strip-types`, which arrived in
Node 22. On Node 20 the host exits with a syntax error the moment it loads a
`.ts` file, and the UI then shows "engine host is not running" — a confusing
symptom for a version problem.

Windows note: if PowerShell refuses to run `pnpm` with a
`PSSecurityException`, allow local scripts once:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

## 2. Install and run

```bash
git clone <your fork or clone URL> Sangam
cd Sangam
pnpm install
pnpm -r build
pnpm -C apps/desktop dev:all
```

`dev:all` is the only command you need day to day. It:

- rebuilds any workspace package whose source is newer than its compiled
  output (so `git pull` never leaves you with a stale-module crash),
- starts the **engine host** on `127.0.0.1:5175`,
- starts the **UI** on `http://localhost:5173`,
- creates a project in `<repo>/dev-project` on first run.

Open <http://localhost:5173>. If you see a red banner saying the engine host
is not running, that terminal died — rerun the one command.

To keep your work somewhere specific:

```bash
pnpm -C apps/desktop dev:all --project /path/to/MyProject
```

## 3. First edit

1. **Import** — drag video files onto the Project panel, or type a full path
   into the box and press Enter. (Files up to 5 GB import by streaming.)
2. **Build a cut** — drag a clip from the bin onto the timeline. Razor with
   the scissors tool, drag edges to trim, use Slip/Slide for Premiere-style
   trims.
3. **Play** — press the play button in the Program monitor. Playback renders
   in chunks and follows the playhead.
4. **Grade** — select a clip, open **Color**: upload a `.cube` LUT, or use
   Basic / Creative / Curves / Wheels / Vignette.
5. **Animate** — open **Motion**: click a stopwatch next to Position, Scale,
   Rotation or Opacity to start keyframing at the playhead, then move the
   playhead and change the value to add the next key.
6. **Export** — open **Export**, pick format/encoder/quality, watch the
   estimated size, and click Export.

## 3b. Running it as a desktop app

`dev:all` runs Sangam in your browser, which is the fastest loop and is what
most of the development uses. To run the real Electron window instead:

```bash
pnpm -C apps/desktop build       # writes dist/ui and dist/host
pnpm -C apps/desktop electron
```

Same engine, same command API — the window talks to it over IPC instead of
HTTP, and it still serves HTTP on 5175 so Claude Desktop can attach.

To produce an installer for your platform:

```bash
pnpm -C apps/desktop package     # → apps/desktop/release/
```

**Honest state of that, as of 1 August 2026:** the Linux target has been built
and the packed app verified by starting it. The Windows (`nsis`) and macOS
(`dmg`) targets are written from the documented option set and **have never
been executed** — the first person to run them is doing so for the first time.
Nothing is signed, so Windows will show SmartScreen and macOS will refuse to
open the app until it is. `docs/engineering/release.md` has the full procedure
and marks every step run or not-run.

If `package` gives you trouble at all, `pnpm -C apps/desktop electron` needs no
packaging and exercises exactly the same code.

## 4. Using Claude with it

Two ways, both driving the *same* command API as the UI:

**In-app panel** — the Claude panel in the Edit workspace. Add an Anthropic API
key in its settings, or use demo mode with no key.

**Claude Desktop (no API key, uses your subscription)** — build the bundle and
install it:

```bash
pnpm -C mcp build && pnpm -C mcp bundle    # → mcp/dist-mcpb/sangam-<version>.mcpb
```

Open that `.mcpb` in Claude Desktop. It asks for two things, and which one you
fill in decides the mode:

- **Sangam app address** — `http://127.0.0.1:5175`, the running app. Claude and
  you then share ONE timeline: its edits appear in your window within about two
  seconds, and the app shows you which frames it is looking at.
- **Project directory** — leave the address empty and point this at a project
  folder instead. The server then owns its own session, which is what a
  headless or scripted run wants.

(The equivalent by hand is `SANGAM_CONNECT_URL` / `SANGAM_PROJECT_DIR` on
`mcp/bin/sangam-mcp.js`.) See [`engineering/mcp.md`](engineering/mcp.md) for
the full tool list and how the two modes differ.

## 5. AI features (optional)

The Python worker powers captions, background removal, enhancement, reframing
and viral-clip detection. Install it into **the same Python the app launches**:

```bash
python -m pip install -e ai-worker
```

Everything has a CPU path that works anywhere. GPU-only extras:

```bash
# background removal (needs an NVIDIA GPU for usable speed)
python -m pip install "rembg[gpu]"

# verify GPU inference is actually available
PYTHONPATH=ai-worker/src python -m sangam_ai.doctor
```
```powershell
# the same check on Windows PowerShell — VAR=value prefixes are Unix-only
$env:PYTHONPATH="ai-worker/src"; python -m sangam_ai.doctor
```

`sangam_ai.doctor` prints the interpreter, the installed onnxruntime
distribution(s), the execution providers, and a specific `advice:` line if
something is wrong. The AI Tools → Background panel has the same report behind
a **Check GPU setup** button.

**The single most common GPU problem**: `rembg` installs the CPU-only
`onnxruntime`, which shadows the GPU build. Fix:

```bash
python -m pip uninstall -y onnxruntime onnxruntime-gpu
python -m pip install onnxruntime-gpu
```

**The second**: `onnxruntime-gpu` alone does not bring the CUDA libraries, and
without them it still *lists* `CUDAExecutionProvider` — that list says how the
wheel was built, not what your machine can load — while every inference quietly
runs on the CPU. Install the extras it declares:

```powershell
python -m pip install "onnxruntime-gpu[cuda,cudnn]"
```

Let pip pick those versions instead of naming NVIDIA packages yourself. The
CUDA majors have to agree: a cuDNN wheel built for CUDA 12 drags in
`cublasLt64_12` and hard-crashes a CUDA 13 runtime, and because both cuDNN
wheels unpack to the same `nvidia/cudnn/bin`, uninstalling one deletes the
other's DLLs. `sangam_ai.doctor` names any library that failed to load on a
`dll:` line and will not report `cuda` while one has.

One caveat worth knowing on a machine that also runs background removal:
`rembg` pulls in `numba` via `pymatting`, which refuses NumPy 2.5 or newer. If
`import rembg` starts failing after an unrelated upgrade, `pip install
"numpy<2.5"` is the fix — and `doctor` will have already told you rembg is not
importable in that interpreter.

## 6. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Every panel greyed out, `ECONNREFUSED 127.0.0.1:5175` in the vite log | The engine host isn't running. Use `dev:all`, not `dev` alone. |
| "No project open" banner | Host started without a project — `dev:all` creates one; or pass `--project <dir>`. |
| `SyntaxError: does not provide an export named …` on startup | A pulled change needs a rebuild. `dev:all` now does this automatically; otherwise `pnpm -r build`. |
| `EBUSY: resource busy or locked` on import (Windows) | A project folder inside a watched source directory. Keep projects outside `apps/`; the default already does. |
| `python` opens the Microsoft Store, or exits with code 9009 (Windows 11) | That is the Store *alias*, not an interpreter. Settings → Apps → Advanced app settings → App execution aliases, turn off `python.exe` and `python3.exe`; or install Python from python.org and point `SANGAM_PYTHON` at its full path. AI Tools → **Check GPU setup** names the interpreter it actually inspected. |
| `ENAMETOOLONG`, or `EPERM` deep inside `node_modules`, during install or `package` (Windows) | The 260-character path limit. Enable long paths once — `git config --system core.longpaths true`, and set `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled` to 1 — or clone to a short root like `C:\Sangam`. |
| Port 5175 already in use | An old host is still running. `taskkill /F /IM node.exe` (Windows) or `pkill -f dev-server.ts`. |
| `Fontconfig error: Cannot load default config file` on a render (Windows) | Not a fontconfig problem. ffmpeg could not open the font file a text layer named, and fell back to fontconfig — which has no default config on Windows, so the render dies instead of merely changing typeface. The error now says this and names where the bundled fonts were looked for; check the layer's font, or set `SANGAM_FONT_DIR`. |
| Preview plays but the exported file looks different | Check `warnings` on the export result — animated params ffmpeg cannot vary over time are baked and listed there ([animation.md](engineering/animation.md)). |
| Background removal produced a soft-edged rectangle | The mock matte ran, not the model. Open **Check GPU setup**; it names the exact interpreter it inspected. |
| AI job seems stuck at low progress | Per-frame model work on a long clip is genuinely slow. The estimate is shown before you run; use Quality **Auto**, or test on a 10-second cut first. |

## 7. Tests

```bash
pnpm -r test                                        # formats, engine, mcp, desktop
node goldens/run.mjs                                # 17 golden frames
cd ai-worker && PYTHONPATH=src python -m pytest -q  # AI worker
cd engine-rs && cargo test --release                # Rust engine (needs libav dev headers)
```

On Windows PowerShell, the two that carry an inline environment variable
become:

```powershell
cd ai-worker; $env:PYTHONPATH="src"; python -m pytest -q
```

`pnpm -r test`, `node goldens/run.mjs` and `cargo test` are the same on every
platform.

`pytest` is not a dependency of the worker itself — `python -m pip install pytest`
if `python -m pytest` reports no such module.

## 8. The Rust engine on Windows (optional)

Nothing in the app needs this: `engine-rs` is the Phase-2 performance path, and
the TypeScript engine is what runs. Skip it unless you are working on the Rust
side. It is written down because getting there took four wrong turns, each of
which fails in a way that does not name its own cause.

```powershell
winget install Rustlang.Rustup
winget install pkgconf.pkgconf
winget install BtbN.FFmpeg.LGPL.Shared.6.1
winget install LLVM.LLVM --version 17.0.6
```

Then, once (they persist for new terminals):

```powershell
$ff = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\BtbN.FFmpeg.LGPL.Shared.6.1_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-n6.1.3-win64-lgpl-shared-6.1"
[Environment]::SetEnvironmentVariable('PKG_CONFIG_PATH', "$ff\lib\pkgconfig", 'User')
[Environment]::SetEnvironmentVariable('LIBCLANG_PATH', 'C:\Program Files\LLVM\bin', 'User')
```

Four things about that list are load-bearing:

- **FFmpeg 6.x, not the 8.x you already have.** `ffmpeg-next 6.1` tracks the
  libav\* ABI of FFmpeg 6. The build needs headers and import libs, which the
  ordinary `Gyan.FFmpeg` package does not ship — hence a *shared* build.
- **The LGPL variant, not GPL.** Doc 02 §7 bans GPL from anything shippable, and
  linking is exactly the case it is about. BtbN publishes both; take `LGPL`.
- **LLVM 17, not the latest.** `ffmpeg-sys-next` uses bindgen 0.64 (2023). With
  libclang 22 it silently emits every FFmpeg struct as opaque — `AVFormatContext`
  becomes `{ _address: u8 }` — and the build dies in ffmpeg-next with dozens of
  `E0609 no field on type` errors that read like a broken crate rather than a
  broken toolchain. Nothing warns you; clang parses the headers fine on its own.
- **Keep the FFmpeg 8 bin ahead of the 6.1 bin on PATH.** The two are both needed
  and they are needed for different things: the test harness *spawns* `ffmpeg` to
  make its fixtures with `-c:v libx264`, which the LGPL build deliberately does
  not have, while the compiled engine *links* against 6.1's DLLs. Their sonames
  differ (`avcodec-62` vs `avcodec-60`), so both can sit on PATH — but if 6.1
  comes first, every fixture fails with `test media generation failed: a.mp4`.
  winget appends, so the default order is already right.
