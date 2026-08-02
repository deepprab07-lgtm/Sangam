# The five open decisions (two now settled)

Doc 05 §7 asks Prabhdeep five questions and the plan has been proceeding on
assumptions ever since. This file makes each one decidable in a few minutes:
what the options are, **what the code already assumes**, what changing that
assumption would now cost, and a recommendation with its reasoning.

They are yours; this is the brief. **Numbers 2 and 3 have since been answered** —
the OSS posture (closed app, Apache-2.0 on `mcp/` and `formats/`) and the
platform (Windows only for now). Each of those sections records the answer and
what it settles, ahead of the recommendation it replaced.

Last updated: 2 August 2026.

---

## 1. Name and brand — keep "Sangam" or rename?

**What the code assumes.** "Sangam" is everywhere and cheap to change in most
places, expensive in a few:

| where | cost to rename |
|---|---|
| package names (`@sangam/*`), directory names | a search and replace |
| `.sangam` project extension, `.sgfx` / `.sgt` formats | a migration for anyone who has files — nobody does yet |
| `appId: com.sangam.editor`, the MCP server name `sangam` | free today; **not free after the first installer ships**, because an appId change is a different application to Windows and macOS, and an MCP server name change breaks every user's config |
| `SANGAM_*` environment variables | a search and replace, plus a docs pass |

**The deadline is the first signed release, not 1.0.** Before that, renaming is
a day. After it, it is a migration for every installed copy.

**What still needs checking, and has not been:** trademark search in India and
the US, `.com` / `.in` domain availability, and whether the name collides in
the video space. None of that can be done from here.

**Recommendation: decide before the first installer, and check the trademark
first.** "Sangam" (confluence) is apt for a product that merges an editor and
an agent, and it reads well to the Indian creator audience that is the wedge.
The risk is genericness — it is a common word, which makes trademark
protection weak and search discovery hard. If the search comes back crowded,
rename now while it costs a day.

---

## 2. Open-source posture — **DECIDED, 2 August 2026: Doc 05's lean**

Prabhdeep took the recommendation below. Written down the same day in three
files, so the repo no longer defaults to "all rights reserved" by omission:

| where | licence |
|---|---|
| root, `apps/`, `engine/`, `engine-rs/`, `ai-worker/` | proprietary — `LICENSE` |
| `mcp/` | **Apache-2.0** — `mcp/LICENSE` |
| `formats/` | **Apache-2.0** — `formats/LICENSE` |

Apache-2.0 rather than MIT for the express patent grant, which matters on a
protocol and a file format other people will implement against, and which
matches the ASWF projects this repo already depends on (OTIO, OCIO). The
`license` field in each `package.json` matches (`UNLICENSED` / `Apache-2.0`).

**Two things are deliberately unfinished.** The licence text has not been
reviewed by a lawyer — it is written to remove ambiguity, not to be an EULA —
and the copyright holder is recorded as "Magadha Studios", which should be
confirmed as the correct legal entity before anything is sold.

The original brief follows.

### The brief that this replaced

Doc 05's own lean: **closed app + free MCP + open `.sgfx` / `.sgt` formats.**

**What the code assumes.** Exactly that lean, and it is already load-bearing:

- The licence guardrails (no GPL/AGPL in the shipped binary, LGPL ffmpeg
  dynamically linked, the `check:ffmpeg` release gate) exist so the app *can*
  be closed. That work is done and would be wasted by going fully open — though
  not harmful.
- The `.mcpb` bundle ships the MCP server standalone. It works with no app,
  against its own project directory. Giving it away costs nothing and is the
  distribution wedge.
- `.sgfx` (transitions) and `.sgt` (templates) are plain JSON + WGSL with
  published schemas. They are already open in every sense but the licence file.

**What each option would now cost.**

- *Fully closed*: what exists, minus the free MCP. Loses the one thing no
  competitor has — nothing else to gain.
- *Open-core (engine open, app paid)*: the engine is `engine/` + `engine-rs/`,
  ~15k lines that encode every hard-won rendering decision in this repo. A fork
  with a thin UI is a weekend's work for somebody. Buys credibility with the
  developer persona (#4 of four).
- *Doc 05's lean*: what is built.

**Recommendation: take Doc 05's lean, and write the licence files now.** The
repo currently has no LICENSE at all, which is the worst state — it says
nothing and defaults to "all rights reserved" while looking like an oversight.
Three files settle it: a proprietary licence at the root, MIT or Apache-2.0 on
`mcp/`, and CC0 or Apache-2.0 on the format schemas in `formats/`.

---

## 3. Platform order — **DECIDED, 2 August 2026: Windows only for now**

Prabhdeep: *"I'm developing on Windows 11 Pro not on Linux, and this product
is also for Windows only for now."* That is stronger than the recommendation
below, which was "Windows first, macOS close behind" — macOS is now **not on
the roadmap**, not merely second.

**What it settles**

- The certificate to buy is an Authenticode one. No Apple Developer account,
  no notarization, no Apple Silicon hardware — the largest cash line in the
  Phase-4 list is deleted, not deferred.
- `electron-builder.yml` keeps its `mac` target as dead configuration. Leaving
  it costs nothing and removing it would have to be undone; but nothing waits
  on it, and `release.md` should stop listing it as a gap.
- **CI is Windows-first.** A `windows-latest` job runs build, tests and the
  golden frames. Ubuntu jobs remain only where the runner is the cheaper way
  to exercise something platform-independent (Python, Rust, packaging).
- Doc 03's RTX 4060 / 8 GB VRAM baseline is now the *only* baseline, so the
  cloud-vs-local split for every model is a single decision rather than a
  per-platform one. Nothing about Apple's unified memory needs sizing.
- Linux stays incidental: it is what the container this was built in runs, and
  it is where the only executed installer build happened. That is a
  development convenience, not a supported target.

**What it does NOT settle.** The wedge audience is Hinglish creators, whose
phones are Android and whose desktops — where they exist — are Windows. That
matches. But it is worth revisiting if the alpha finds editors on Macs, which
is where a disproportionate share of *paid* editing work sits.

**What the code assumed before this.** Windows-first, macOS close behind,
Linux incidentally:

- `electron-builder.yml` has `win` (nsis), `mac` (dmg) and `linux` targets, but
  **only the Linux one has ever been executed**.
- The renderer's Windows-specific work is done: `filterPath` escaping, fonts
  resolved at call time rather than from a hard-coded `/usr/share/fonts` path
  (which produced *no title at all* on Windows), model storage in
  `%LOCALAPPDATA%`.
- The dev/test GPU baseline in Doc 03 is an RTX 4060 — a Windows machine.

**What confirming Windows-first costs:** nothing; it is the state of the repo.
**What changing to macOS-first would have cost:** an Apple Developer account
and notarization before any user saw a build (macOS *refuses* to open unsigned
apps, where Windows only warns), plus Apple Silicon build/test hardware.

**Recommendation (superseded by the decision above): confirm Windows-first.**
It matches the wedge audience's hardware, the GPU baseline the AI features
were sized against, and the one platform where an unsigned alpha can actually
be handed to a tester.

---

## 4. Business ambition — indie or venture

Doc 05 says the plan works for both **up to the Phase-2 fork**, and Phase 2 is
done in software.

**What the code assumes: neither, deliberately.** Nothing built so far commits
either way — no telemetry, no account system, no server. That was the right
call and it is now the thing blocking two Phase-4 items:

- **Licence enforcement** has no design because the entitlement source is
  undecided (an offline signed key suits indie; a server check suits venture).
- **Cloud metering** likewise: Doc 05's pricing says "per minute of video,
  never opaque credits", which needs a backend that does not exist and should
  not be built speculatively.

**What each unlocks.** Indie: ship the Studio one-time licence with an offline
key, no servers, no recurring cost, no investors. Venture: needs a team, a
backend, an English-market push, and changes what Phase 3+ should prioritise.

**Recommendation: decide before writing any enforcement code, and default to
indie unless there is a reason not to.** The anti-subscription Studio tier is
one of Doc 05's four verified open gaps and is *easier* for an indie to
deliver credibly. An offline signed key is a few hundred lines and no
infrastructure. It is also reversible: an indie product that finds traction can
raise money; a venture-shaped product with a metering backend cannot become
lean again cheaply.

---

## 5. The first wedge audience

Doc 05: *"do you have direct access to Hinglish creators for the alpha?"* —
the first 10 users decide the roadmap, and this is the only one of the five
that no amount of code can answer.

**What is blocked on it right now, concretely:**

- **The bundled sample project** (Doc 04 §6) needs real creator footage.
  Synthetic colour bars cannot deliver the intended first-run "aha", and every
  golden frame in this repo is bars and gradients for exactly that reason.
- **The Hinglish WER benchmark** Doc 02 §9 specifies — 50 real clips — has no
  clips. The transcription path has only ever run against mock words and
  synthetic tone.
- **Phase 0's kill criterion** ("if Hinglish captions cannot visibly beat
  CapCut on real creator audio, pivot") has never been tested, because there is
  no real creator audio here.

**Recommendation: this is the highest-value thing you can do that I cannot.**
Ten minutes of real Hinglish speech, with permission to ship a clip of it,
unblocks the sample project, the WER benchmark and the Phase-0 kill check at
once — and those three are the only remaining items that decide whether the
wedge is real.

---

## Summary

| # | decision | blocked work | deadline |
|---|---|---|---|
| 1 | Name | appId, MCP server name | before the first signed installer |
| 2 | ~~OSS posture~~ | **DECIDED 2 Aug 2026: closed app, Apache-2.0 `mcp/` + `formats/`.** Files written; lawyer review and the legal entity still outstanding | settled |
| 3 | ~~Platform order~~ | **DECIDED 2 Aug 2026: Windows only for now.** Authenticode, not Apple | settled |
| 4 | Indie vs venture | licence enforcement, cloud metering | before writing either |
| 5 | Alpha audience | sample project, WER benchmark, Phase-0 kill check | now — it gates the wedge |
