# `vendor/ffmpeg/` — where the bundled ffmpeg goes

**This directory is empty on purpose.** No ffmpeg binary is committed to this
repository; a few hundred MB of platform-specific executables do not belong in
git, and the binary that ships has to be re-verified per release anyway.

The host looks here for a bundled build. Drop `ffmpeg` and `ffprobe`
(`ffmpeg.exe` / `ffprobe.exe` on Windows) in this directory, together with
their licence text, and everything — the frame server, export, import probing
and the Python sidecar — uses them instead of whatever is on PATH.

## Search order (apps/desktop/src/host/ffmpeg-runtime.ts)

| Order | Where | Used by |
|---|---|---|
| 1 | `$SANGAM_FFMPEG` / `$SANGAM_FFPROBE` (absolute paths) | a developer pinning one build |
| 2 | `$SANGAM_FFMPEG_DIR` | CI, portable installs |
| 3 | `$resourcesPath/ffmpeg` | the packaged Electron app (`extraResources`) |
| 4 | `apps/desktop/vendor/ffmpeg` | this directory: repo checkout, unpacked build |
| 5 | `PATH` | development, and any machine that already has ffmpeg |

A directory only counts as a bundle when **both** binaries are present and
executable — a half-bundle silently falling back to PATH for `ffprobe` would
mean imports and renders came from two different ffmpeg builds.

## The licence rule is absolute (Doc 02 §7)

The bundled build must be **LGPL and dynamically linked**:

- **never** `--enable-gpl` — that is what pulls in x264/x265 and relicenses
  the whole binary as GPL;
- **never** `--enable-nonfree` — that makes the binary undistributable at all.

H.264/HEVC go through OS and hardware codecs; AV1 (libsvtav1/libaom, both
BSD-family) is the default where we choose. Software x264/x265 stay an
optional user-fetched download — the HandBrake pattern — which is why "the
good encoder is not installed" is a normal state everywhere in the app and
never an error.

`--enable-version3` on its own is **LGPLv3, not GPL**, and is allowed.

This is checked against the binary, not against a build recipe:

```
node apps/desktop/scripts/check-ffmpeg-bundle.mjs
```

reads the `configuration:` line the binary itself prints, classifies the
licence, and exits non-zero on a GPL or nonfree build, on a missing binary, or
on a bundle with no licence text beside it. Run it in the release pipeline
before an installer is produced.

## What ships beside the binaries

- `COPYING.LGPLv2.1` (or the `LICENSE`/`COPYING*` file from the build) — the
  resolver reports it as `licenseTextPath`, and the checker fails without it.
- The **written offer for the corresponding source**, plus the exact
  configure line the build used. LGPL §6 requires that a user can relink the
  app against a modified ffmpeg; dynamic linking is what makes that possible,
  and the offer is what makes it findable. This is a build artifact, not a
  README sentence.

## Suggested sources for an LGPL build

Prebuilt LGPL binaries exist (BtbN's `ffmpeg-master-*-lgpl` builds, for
example); whichever is used, **verify the `configuration:` line of the exact
file being shipped** with the checker above rather than trusting the filename.
Building from source with `./configure --disable-gpl --disable-nonfree
--enable-shared` and no x264/x265 is the option with no ambiguity.
