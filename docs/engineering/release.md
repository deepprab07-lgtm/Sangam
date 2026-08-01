# Cutting a release

`docs/engineering/packaging.md` says what the packaging machinery IS. This is
the ordered procedure for using it, and the list of gates that must pass
before anything leaves this machine.

Nothing here is aspirational: every step marked **[runs]** has been executed
in this repo, and every step marked **[never run]** has not. The point of
separating them is that a runbook whose steps have never been executed is a
wish list, and following it blind is how a broken build ships.

---

## 0. Decide what "a release" means this time

| Kind | Who gets it | Signed | ffmpeg |
|---|---|---|---|
| **Dev build** | you | no | whatever is on `PATH` |
| **Alpha** (Doc 03 Phase 1: 10 users) | people you know, told plainly it is unsigned | no | bundled LGPL, or documented as a prerequisite |
| **Beta / 1.0** | strangers | **required** | bundled LGPL, with source offer |

An unsigned build handed to a stranger is a support burden, not a release:
Windows SmartScreen blocks it and macOS refuses to open it. Do not skip §5
for anything past alpha.

---

## 1. The tree must be green — [runs]

```
pnpm install --frozen-lockfile
pnpm -r build
pnpm -r test
node goldens/run.mjs                     # golden frames, two gates
cd ai-worker && python -m pytest -q      # the Python worker
cd engine-rs && cargo test --release     # the Rust engine
```

`goldens/run.mjs` failing is **not** automatically a bug: it means the picture
changed. Open `goldens/actual/` next to `goldens/expected/` and *look* before
deciding, then re-record with `--update` only if the change was intended.
That is the whole discipline the golden net exists for.

## 2. Version numbers, in the two places a user sees them — [runs]

`apps/desktop/package.json` and `mcp/mcpb/manifest.json` must agree.
`pnpm -C mcp bundle` refuses to build when they differ, because those are the
numbers a host shows the user and a mismatch makes bug reports meaningless.

The Electron artifact takes its version from `apps/desktop/package.json`
(`Sangam-<version>-<os>-<arch>.<ext>`).

## 3. ffmpeg: put a real LGPL build in place — [never run]

The app resolves ffmpeg from `apps/desktop/vendor/ffmpeg` (see packaging.md
§2) and `.gitignore` keeps binaries out of git, so a fresh checkout has an
empty directory and a README. Before a release:

1. Obtain or build `ffmpeg` + `ffprobe` for the target platform, configured
   **without** `--enable-gpl` and **without** `--enable-nonfree`.
   `--enable-version3` alone is LGPLv3 and is fine.
2. Put both binaries in `apps/desktop/vendor/ffmpeg/`, together with the LGPL
   licence text, the **written offer for the corresponding source**, and the
   exact `configure` line used. `vendor/ffmpeg/README.md` lists this.
3. Gate on it:

   ```
   pnpm -C apps/desktop check:ffmpeg        # NO --any: this is the gate
   ```

   It reads the binary's own `configuration:` line rather than trusting a
   build recipe, and fails on GPL or non-free. CI runs it with `--any`, which
   reports without gating — a distro ffmpeg on a runner is a GPL build and
   that is fine to develop against. Only *bundling* is forbidden.

**This has never been done here.** The resolution path, the licence
classification and the PATH prepend were all proven with a stand-in bundle
(two shell scripts reporting a chosen configuration line). That exercises
everything except whether a real several-hundred-megabyte LGPL build decodes
anything.

## 4. Build and check the artifacts

### The desktop app — [runs on Linux, never run on Windows/macOS]

```
pnpm -C apps/desktop build                # dist/ui + dist/host
pnpm -C apps/desktop package              # release/Sangam-<v>-<os>-<arch>.<ext>
pnpm -C apps/desktop smoke:packaged       # start the PACKED app and check it
```

`smoke:packaged` is not optional. It boots the packed binary, drives
`window.sangam.invoke` through the real preload bridge, and checks separately
that the UI *mounted* and that the window *painted* — the two failure modes
that look identical from the outside. The first time it ran it caught a
packaged app that started perfectly and rendered a blank window.

Cross-platform builds need their own runners. electron-builder can be asked to
target another OS, but the honest position is that neither the Windows `nsis`
nor the macOS `dmg` block in `electron-builder.yml` has ever been executed;
they are written from the documented option set.

### The MCP bundle — [runs]

```
pnpm -C mcp build
pnpm -C mcp bundle                        # mcp/dist-mcpb/sangam-<v>.mcpb
```

The build script **starts the packed server** over stdio and fails unless it
lists tools, because a bundle that unzips but cannot run is the entire risk.
It prints the sha256 — record it with the release.

## 5. Signing — [never run]

Not solvable by writing code, and the long-lead item on this list.

- **Windows:** an OV or EV code-signing certificate. EV avoids the SmartScreen
  reputation ramp; OV is cheaper and accrues reputation over downloads. Wire
  it into `electron-builder.yml`'s `win` block *after* the certificate exists
  — a config referencing a certificate nobody has cannot be tested and reads
  as done.
- **macOS:** an Apple Developer account, a Developer ID Application
  certificate, hardened runtime, and **notarization** (a round trip to Apple,
  not a local signature). Without it, Gatekeeper refuses to open the app at
  all — not a warning, a refusal.
- **Linux:** nothing is required. This is why the Linux artifact is the one
  that exists.

Never commit a certificate or its password. They belong in the CI secret
store, referenced by environment variable.

## 6. Publish — [never run]

No release pipeline exists, because there has been nothing signed to publish.
When there is, it needs: the artifacts, their checksums, the ffmpeg source
offer honoured (a URL that actually serves the corresponding source for the
LGPL build shipped), and release notes that say plainly what is a mock and
what is real — the `ai_doctor` output is the honest inventory to write from.

Auto-update is deliberately out of scope until builds are signed and there is
a hosting target. Until then a "check for updates" that opens a download page
is honest and costs nothing.

## 7. After the release

- Tag the commit that produced the artifacts, not a later one.
- Record the sha256 of every artifact next to the tag.
- Update `docs/product/roadmap-status.md` — it is the five-minute read for
  deciding what to do next, and a stale one is worse than none.

---

## The gates, as one list

Copy this into a release checklist; every line is a command whose failure
stops the release.

```
pnpm -r build                             # compiles
pnpm -r test                              # unit + integration
node goldens/run.mjs                      # the picture did not change
pytest (ai-worker) / cargo test (engine-rs)
pnpm -C apps/desktop check:ffmpeg         # bundled ffmpeg is LGPL, with texts
pnpm -C apps/desktop smoke:host           # built host runs with no TS loader
pnpm -C apps/desktop smoke:electron       # the shell boots and paints
pnpm -C apps/desktop smoke:packaged       # the PACKED app boots and paints
pnpm -C mcp bundle                        # the packed MCP server starts
```

Everything above the ffmpeg line runs in CI on every push. The four below it
are release-time, and only the ffmpeg gate has never been satisfied here.
