# The default test video

`mountain-road.mp4` — 1916×1080, 24 fps, 6.04 s, 145 frames, H.264 Main,
yuv420p, **no audio stream**. 13 MB.

Resolved through `sampleMediaPath()` in `engine/src/render/sample.ts`, which is
the only place the path is written. `SANGAM_SAMPLE_MEDIA` overrides it.

## Why a real clip is here at all

Every other pixel this project renders in a test is synthetic — `testsrc2`
bars, a `gradients` ramp, a flat red field. Those are right for the golden net,
which has to be deterministic, tiny and regenerable from a command line. They
are useless for the class of bug that only appears on footage something really
produced.

Three of this file's numbers are the point:

| | why |
|---|---|
| **1916 wide, not 1920** | An odd-ish width is what catches even-dimension assumptions. `yuv420p` needs both axes even, and the fit, pad and crop arithmetic all round. A 1920-wide file would never fail. |
| **24 fps, not 30** | Every conform path assumes nothing about the source rate; this is the file that proves it rather than the file that agrees with it. |
| **Dark scene, fine detail, real gradients** | Scopes, banding and the colour sections read differently on a synthetic ramp than on a night sky. |

## What it cannot test

**It has no audio track.** So it does not exercise transcription, Hinglish
captions or the WER benchmark, silence removal, filler removal, ducking, beat
detection, voice enhancement, waveforms, or the audio half of an export.

Those still need **real creator audio**, which this repo does not have.
CLAUDE.md lists the bundled sample project, the WER benchmark and Phase 0's
kill check as blocked on exactly that, and this file does not unblock them.

At 6 seconds it is also short for scene detection and viral-clip scoring, which
want minutes.

## Not shipped

`electron-builder.yml` does not carry this. It is a test asset, and an
installer should not grow by 13 MB for a file no user opens.
