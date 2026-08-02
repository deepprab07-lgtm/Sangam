/**
 * The command contract between the UI and the engine host.
 *
 * One rule (Doc 02 §2): the UI and Claude drive the engine through the SAME
 * validated command API. These commands mirror the MCP tool surface; the HTTP
 * dev host, the Electron IPC bridge, and the built-in Claude panel all speak
 * exactly this.
 */

import type { TimelineSummary } from '@sangam/engine';

/** Times cross the wire as {num,den} rationals or plain seconds. */
export type WireTime = number | { num: number; den: number };

/**
 * AI jobs (docs/engineering/ai-jobs.md): every kind is a Python
 * `sangam_ai.<kind>` CLI run through the job queue. Media-producing kinds
 * (enhance, voice, reframe, background, tts) auto-import their output as new
 * media; data kinds (beats, clips, silence, fillers) put their JSON straight
 * in the job result. Two exceptions to the "operates on a media item" shape:
 * `tts` synthesizes from a script and takes NO mediaId, and `fillers` reads a
 * transcript (pass words, or it transcribes the media first).
 */
export type AiJobKind =
  | 'enhance'
  | 'voice'
  | 'reframe'
  | 'background'
  | 'beats'
  | 'clips'
  | 'silence'
  | 'tts'
  | 'fillers';

export interface AiJobWord {
  text: string;
  /** Seconds. */
  start: number;
  /** Seconds. */
  dur: number;
  line?: number;
}

/** Union of every kind's params — each kind reads only the fields it needs. */
export interface AiJobParams {
  /** enhance: smooth60|smooth90|denoise|upscale2x · background: remove|blur|color. */
  mode?: string;
  profile?: 'clean' | 'podcast';
  targetLufs?: number;
  target?: '9x16' | '1x1' | '4x5';
  strategy?: 'auto' | 'center';
  minBpm?: number;
  maxBpm?: number;
  count?: number;
  minDur?: number;
  maxDur?: number;
  threshold?: number;
  minDuration?: number;
  /** clips + fillers: pre-transcribed words; omit to auto-transcribe (backend auto). */
  words?: AiJobWord[];
  /** tts: the script to speak (or textFile). */
  text?: string;
  /** tts: read the script from this UTF-8 file instead of `text`. */
  textFile?: string;
  /** tts: hi_female | hi_male | en_female | en_male. */
  voice?: string;
  /** tts: speaking rate multiplier, 0.5–2.0. */
  speed?: number;
  /** tts: auto | kokoro | mock. */
  backend?: string;
  /** fillers: also cut ambiguous markers (to, so, na, right…) without a pause. */
  aggressive?: boolean;
  /** fillers: pause (seconds) that marks an ambiguous word as a filler. */
  gap?: number;
  /** fillers: extra filler words / words never to cut. */
  extra?: string[];
  keep?: string[];
  /** fillers: false leaves repeated words alone. */
  includeStutters?: boolean;
  [key: string]: unknown;
}

export interface WireWord {
  text: string;
  start: WireTime;
  dur: WireTime;
  line?: number;
}

/** Edit ops accepted by apply_edits — validated host-side by the engine. */
export type WireEditOp = Record<string, unknown> & { op: string; opId?: string };

export interface CommandMap {
  create_project: {
    args: { directory: string; name: string; width?: number; height?: number; fps?: number };
    result: { projectId: string; directory: string };
  };
  open_project: {
    args: { directory: string };
    result: { projectId: string; directory: string };
  };
  get_summary: {
    args: {
      /**
       * Which timeline to describe (sequence id or exact name). Omit for the
       * one currently open. Reading another sequence must not SWITCH to it —
       * the UI and the agent share one document, so opening a timeline is a
       * visible act (`set_active_sequence`) and describing one is not.
       */
      sequence?: string;
    };
    result: TimelineSummary;
  };
  /**
   * The bin, plus whether each item's FILE IS STILL THERE.
   *
   * `online` is checked at call time rather than stored: it is a fact about
   * the filesystem right now, and writing it into the document would go stale
   * the moment somebody plugs the drive back in.
   *
   * Pass `searchDir` when something is offline and the answer carries
   * `relinkCandidates` — files in that folder whose base name matches a
   * missing one. Feed them to `apply_edits` `relink_media`. Omit it and no
   * folder is walked, because the search is not free and the answer is
   * useless unless something is actually missing.
   */
  list_media: {
    args: { searchDir?: string };
    result: {
      media: Array<{
        id: string;
        path: string;
        kind: string;
        durationSeconds: number;
        width?: number;
        height?: number;
        hasAudio: boolean;
        /** True when a 720p scrubbing proxy has been generated (make_proxy). */
        hasProxy: boolean;
        /** False when the file is gone. Virtual kinds are always true. */
        online: boolean;
        /** File size at import, when the document records one. */
        sizeBytes?: number;
      }>;
      relinkCandidates?: Array<{
        media: string;
        path: string;
        /** 'exact' = same name AND size; 'name' = same name, different size. */
        match: 'exact' | 'name';
        sizeBytes: number;
        expectedBytes?: number;
      }>;
    };
  };
  import_media: {
    args: { path: string; copy?: boolean };
    result: { mediaId: string; kind: string; durationSeconds: number };
  };
  /**
   * Doc 01 §6: get generated and stock assets into the bin. Downloads a URL
   * and then routes through the SAME import_media path everything else uses
   * (ffprobe, the 5 GB cap, the uniquifying copy into media/, the id mint), so
   * a downloaded file is indistinguishable from a dragged one.
   *
   * This is the one command that reaches the network on the caller's say-so,
   * and the caller may be an agent acting on text it read from a transcript or
   * a frame. Every guard — https only, no loopback/private hosts, per-hop
   * redirect re-checks, the size cap enforced DURING the stream, a file name
   * we derive rather than one the server names, a wall clock, and deletion of
   * any partial download — is documented at the top of mcp/src/url-import.ts.
   */
  import_media_from_url: {
    args: {
      url: string;
      /** Preferred file stem; sanitized to a whitelist like a URL-derived one. */
      fileName?: string;
      /** Byte cap enforced while streaming (default 512 MB, ceiling 5 GB). */
      maxBytes?: number;
      /** Whole-download wall clock in ms (default 120 s). */
      timeoutMs?: number;
    };
    result: {
      mediaId: string;
      kind: string;
      durationSeconds: number;
      /** Name as it landed in media/ (uniquified if it collided). */
      fileName: string;
      path: string;
      bytes: number;
      /** What the server claimed. The probe, not this, decided what it is. */
      contentType: string | null;
      /** Where the bytes came from after redirects. */
      finalUrl: string;
      redirects: string[];
    };
  };
  apply_edits: {
    args: { ops: WireEditOp[]; description?: string; batchId?: string };
    result: {
      ok: boolean;
      results?: Array<{ op: string; created: string[]; warnings: string[] }>;
      issues?: Array<{ code: string; path: string; message: string }>;
      autoSnapshotId?: string;
    };
  };
  get_frame: {
    args: {
      at: WireTime;
      width?: number;
      quality?: 'draft' | 'full';
      includeCaptions?: boolean;
      /** 'ui' = the app's own viewer (does not count as agent vision). */
      source?: 'ui' | 'agent';
      /** Render another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
  };
  get_contact_sheet: {
    args: {
      count?: number;
      columns?: number;
      tileWidth?: number;
      source?: 'ui' | 'agent';
      /** Render another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: { pngBase64: string; widthPx: number; heightPx: number };
  };
  /** Lumetri-class scopes: analyze the composed frame at a time. */
  get_scope: {
    args: {
      at: WireTime;
      kind: 'waveform' | 'vectorscope' | 'histogram';
      width?: number;
      source?: 'ui' | 'agent';
      /** Analyze another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
  };
  /** Generate a 720p all-intra scrubbing proxy for a video media item (job). */
  make_proxy: {
    args: { mediaId: string };
    result: { jobId: string };
  };
  /** Audio waveform strip for a media item (cached per media+size). */
  get_waveform: {
    args: { mediaId: string; width?: number; height?: number };
    result: { pngBase64: string; widthPx: number; heightPx: number };
  };
  /**
   * MULTICAM SYNC: line up several recordings of the same moment by ear.
   *
   * Analysis only — it reads files and returns numbers, and changes nothing.
   * The grouping is `apply_edits { op: 'create_multicam' }`, which takes these
   * offsets. That split is deliberate: an op is pure and synchronous, and
   * listening to ten minutes of audio is neither.
   */
  analyze_sync: {
    args: {
      /** Media ids, two or more. The first is the reference. */
      mediaIds: string[];
      /** Seconds of each file to examine. Default 600. */
      maxSeconds?: number;
      /** Ignore offsets larger than this, in seconds. */
      maxOffsetSeconds?: number;
    };
    result: {
      angles: Array<{
        mediaId: string;
        /** Where this angle goes relative to the reference at 0. May be negative. */
        offsetSeconds: number;
        /** Peak against the correlation background. >4 is a clear match; ~0 is a guess. */
        confidence: number;
        analyzedSeconds: number;
      }>;
      /** Named rather than implied — a low-confidence angle is not a failure, it is news. */
      warnings: string[];
    };
  };
  /**
   * Poster frame for a media item, straight from the source file (cached per
   * media+time+size). This is deliberately NOT a sequence render: the Media
   * workspace browses footage that may not be on the timeline at all.
   */
  get_media_thumbnail: {
    args: { mediaId: string; atSeconds?: number; width?: number };
    result: { pngBase64: string; widthPx: number; heightPx: number; atSeconds: number };
  };
  /**
   * Doc 02 §6.1's get_clip_thumbnails: a FILMSTRIP of one clip — several
   * frames across it tiled into one png, read from the clip's SOURCE footage
   * through its in-point and speed. Distinct from get_frame/get_contact_sheet,
   * which composite the whole sequence, and from get_media_thumbnail, which is
   * one poster frame for the bin.
   *
   * This one counts as AGENT VISION (it bumps visionSeq) — get_media_thumbnail
   * and get_waveform do not, because the bin and the timeline call those on
   * every render and the "Claude is viewing this frame" chip must mean what it
   * says.
   */
  get_clip_thumbnails: {
    args: {
      clipId?: string;
      mediaId?: string;
      count?: number;
      tileWidth?: number;
      fromSeconds?: number;
      toSeconds?: number;
      source?: 'ui' | 'agent';
    };
    result: {
      pngBase64: string;
      widthPx: number;
      heightPx: number;
      mediaId: string;
      clipId?: string;
      fromSeconds: number;
      toSeconds: number;
      tiles: Array<{ sourceSeconds: number; timelineSeconds?: number }>;
    };
  };
  /**
   * Doc 02 §6.1's get_waveform_image: the shape of a clip's audio over its own
   * source range. The agent-facing sibling of `get_waveform` (which draws a
   * whole media item for the timeline strips and stays out of visionSeq).
   */
  get_waveform_image: {
    args: {
      clipId?: string;
      mediaId?: string;
      width?: number;
      height?: number;
      fromSeconds?: number;
      toSeconds?: number;
      source?: 'ui' | 'agent';
    };
    result: {
      pngBase64: string;
      widthPx: number;
      heightPx: number;
      mediaId: string;
      clipId?: string;
      fromSeconds: number;
      toSeconds: number;
    };
  };
  /**
   * Doc 02 §6.1's get_selection — "what is the user looking at". SELECTION IS
   * HOST STATE, not document state and not UI-only state: the document must
   * not gain a dirty flag or an undo entry because someone clicked a clip, and
   * an out-of-process MCP client cannot read React. The host process is the
   * one thing every client already shares, and it already holds exactly this
   * kind of ephemeral view state (seq, visionSeq).
   *
   * The UI REPORTS its selection with set_selection; nothing else writes it.
   * If the app has never reported (fresh host, headless run), get_selection
   * answers hasSelection:false and says so rather than inventing a selection.
   */
  get_selection: {
    args: Record<string, never>;
    result: {
      hasSelection: boolean;
      selectedClipIds: string[];
      /** Full detail for the selected clips that still exist in the document. */
      clips: Array<{
        id: string;
        track: string;
        media: string;
        startSeconds: number;
        durationSeconds: number;
        endSeconds: number;
        inSeconds: number;
        speed: string;
        volume: number;
        fx: string[];
        label?: string;
      }>;
      /** Ids the app reported that no longer exist (deleted since). */
      staleClipIds: string[];
      playheadSeconds: number | null;
      workspace: string | null;
      sourceMediaId: string | null;
      /** Seconds since the app last reported; null when it never has. */
      reportedSecondsAgo: number | null;
      note?: string;
    };
  };
  /**
   * The UI reporting its selection/playhead to the host so agents can read it
   * (see get_selection). Not a document mutation: it does not bump seq, is not
   * undoable, and is never saved to the .sangam file. Deliberately NOT exposed
   * as an MCP tool — agents read the user's selection, they do not move it.
   */
  set_selection: {
    args: {
      selectedClipIds?: string[];
      playheadSeconds?: number;
      workspace?: string;
      sourceMediaId?: string | null;
    };
    result: { ok: boolean };
  };
  /**
   * Doc 02 §6.1's escape hatch, permission-gated per project (see
   * mcp/src/run-script.ts for the full reasoning). Runs an ordered list of
   * allow-listed command-API steps with ${ref} substitution between them —
   * never shell, never eval. OFF unless <project>/sangam.permissions.json says
   * `{"runScript": {"enabled": true}}`; no command can write that file.
   */
  run_script: {
    args: {
      steps: Array<{ cmd: string; args?: Record<string, unknown>; as?: string }>;
      description?: string;
    };
    result: {
      ok: boolean;
      steps: Array<{ step: number; cmd: string; ok: boolean; result?: unknown; error?: unknown }>;
      failedStep?: number;
      /** Auto-snapshot taken before the script when any step could mutate. */
      autoSnapshotId?: string;
    };
  };
  transcribe: {
    args: { mediaId: string; backend?: string; langMode?: string };
    result: {
      ok: boolean;
      words?: WireWord[];
      stats?: { wordCount: number; backend: string; lang: string };
      code?: string;
      message?: string;
    };
  };
  add_captions: {
    args: {
      words: WireWord[];
      style?: string;
      lang?: string;
      verticalPosition?: number;
      remapFromMedia?: string;
    };
    result: { ok: boolean; captionTrackId?: string; wordCount?: number; droppedByRemap?: number };
  };
  /**
   * Doc 01 §6's "SRT/ASS interchange", inbound: read a subtitle file the user
   * already has (SRT, WebVTT or ASS/SSA) and lay it down as a caption track.
   *
   * One command rather than parse-then-add, mirroring `import_media`: "import
   * these subtitles" is one action, and it lands on the same
   * `add_caption_track` op every other path uses.
   *
   * `warnings` is part of the deliverable, not decoration. A subtitle file
   * stores one time per LINE, so per-word times are ESTIMATED — karaoke fill
   * and word pop will be approximate, and the caller has to be told.
   */
  import_captions: {
    args: {
      /**
       * Path to the .srt / .vtt / .ass file on the machine running the host.
       * Exactly one of `path` or `text` — the browser cannot read a path, so
       * a file picked in the UI arrives as `text` the way a LUT arrives as
       * base64. Subtitle files are small enough that sending the content
       * beats staging it on disk first.
       */
      path?: string;
      /** File CONTENT, for a browser-picked file. */
      text?: string;
      /** Only used to break a tie when `text`'s content is ambiguous. */
      fileName?: string;
      style?: string;
      lang?: string;
      verticalPosition?: number;
    };
    result: {
      ok: boolean;
      captionTrackId?: string;
      /** What the CONTENT turned out to be, which may not match the extension. */
      format?: 'srt' | 'vtt' | 'ass';
      cueCount?: number;
      wordCount?: number;
      warnings?: string[];
    };
  };
  /**
   * The outbound half of Doc 01 §6's subtitle interchange: write the caption
   * track out as a standalone `.srt` or `.ass` without encoding the video.
   *
   * `start_export { writeSrt: true }` already produces a sidecar, but it
   * re-encodes the whole programme to do it — minutes of GPU for a few
   * kilobytes of text. This is a document walk. Uniquified like every other
   * thing written into exports/, never overwritten.
   *
   * ASS carries the STYLE (font, colour, outline, position, per-word karaoke
   * timing); SRT carries the words and their line timings and nothing else,
   * which is what every platform's upload form wants.
   */
  export_captions: {
    args: {
      /** Which track; omit for the first one in the sequence. */
      captionTrackId?: string;
      format?: 'srt' | 'ass';
      /** Plain file name inside exports/; extension supplied from `format`. */
      fileName?: string;
      sequence?: string;
    };
    result: {
      path: string;
      fileName: string;
      format: 'srt' | 'ass';
      /** Cues for SRT (one per line), events for ASS. */
      lineCount: number;
      bytes: number;
    };
  };
  set_caption_style: {
    args: { captionTrackId: string; style: string };
    result: { ok: boolean };
  };
  render_preview: {
    args: {
      start: WireTime;
      end: WireTime;
      width?: number;
      /** Preview another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: { path: string; durationSeconds: number };
  };
  start_export: {
    args: {
      fileName?: string;
      /** Quality-mode rate control (ignored when videoBitrateKbps is set). */
      crf?: number;
      /** Bitrate-mode rate control: average video bitrate in kbps. */
      videoBitrateKbps?: number;
      /** x264 = CPU H.264 (default); *_nvenc = NVIDIA GPU; vp9 = CPU WebM. */
      encoder?: 'x264' | 'h264_nvenc' | 'hevc_nvenc' | 'vp9' | 'prores' | 'dnxhr' | 'qtrle';
      /** ProRes flavour (default 'hq', or '4444' when alpha is asked for). */
      proresProfile?: 'proxy' | 'lt' | 'standard' | 'hq' | '4444' | '4444xq';
      /** DNxHR flavour (default 'hq'); none of them carries alpha. */
      dnxhrProfile?: 'lb' | 'sq' | 'hq' | 'hqx' | '444';
      /**
       * Keep transparency instead of compositing onto black. Needs an encoder
       * that can carry it (prores 4444/4444xq, qtrle, vp9 in webm) — anything
       * else is refused rather than written opaque.
       */
      alpha?: boolean;
      format?: 'mp4' | 'mov' | 'mkv' | 'webm';
      /** Output frame rate (24/30/60/90/120…); default = sequence fps. */
      fps?: number;
      /** duplicate = repeat frames (fast); interpolate = optical-flow (slow). */
      fpsMode?: 'duplicate' | 'interpolate';
      audioBitrateKbps?: number;
      audioSampleRate?: number;
      audioChannels?: 1 | 2;
      /**
       * One-click loudness normalization of the finished mix (Doc 01 §6):
       * -14 LUFS (YouTube/Spotify), -16 (Apple Podcasts), -23 (EBU R128
       * broadcast). Omit for none. Single-pass loudnorm — see
       * docs/engineering/audio.md.
       */
      loudnessTargetLufs?: number;
      /** True-peak ceiling in dBTP for that normalization (default -1.0). */
      loudnessTruePeakDb?: number;
      /**
       * Timecode for the output's FIRST FRAME, e.g. `01:00:00:00`. Defaults to
       * the sequence's own `startTimecode` — what makes a master a hand-off
       * rather than a video, because a client's notes are written in it.
       */
      startTimecode?: string;
      writeSrt?: boolean;
      burnCaptions?: boolean;
      overwrite?: boolean;
      /** Export another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: { jobId: string };
  };
  /**
   * OpenTimelineIO export (Doc 01 §6): hand this cut to Resolve or Premiere.
   * SYNCHRONOUS — it is a pure data transform over the document and takes
   * milliseconds, so it does not go through the job queue.
   *
   * EXPORT ONLY, never a round trip: `dropped` names every class of thing OTIO
   * cannot hold (effects, animations, captions, crop/mask/blend/volume,
   * non-dissolve transitions) and is as much the deliverable as the file —
   * whoever receives the .otio has to be told what is not in it. The file is
   * uniquified rather than overwritten, like LUT imports.
   */
  export_otio: {
    args: {
      /** Plain file name inside exports/ (default timeline.otio). */
      fileName?: string;
      /** Timebase for every RationalTime (default: the sequence fps). */
      rate?: number;
      /** Hand off another sequence without opening it (id or exact name). */
      sequence?: string;
    };
    result: {
      path: string;
      fileName: string;
      durationSeconds: number;
      warnings: string[];
      dropped: Array<{ kind: string; count: number; detail: string }>;
      /** Always false — stated in the result and in the file's own metadata. */
      roundTrip: false;
    };
  };
  /**
   * Save a selection of clips as a `.sgt` template in <project>/templates/
   * (Doc 01 §6 — the .mogrt equivalent). A template carries NO media files:
   * every clip is either a virtual layer (text/shape/adjustment) or a media
   * slot the instantiator fills from their own bin.
   *
   * UI-only on purpose (like get_waveform / get_media_thumbnail): authoring a
   * template is a design act performed on a selection the user made, and the
   * MCP surface is at 38 tools against Doc 02's ~40-60 degradation line.
   * Agents INSTANTIATE templates through apply_edits' instantiate_template op,
   * which resolves a template by name — see mcp/src/templates.ts.
   */
  create_template: {
    args: {
      /** Document clip ids that become the design. */
      clips: string[];
      name: string;
      description?: string;
      /** Expose every text.basic layer's copy as a text slot (default true). */
      textSlots?: boolean;
      /** Expose the palette, grouped by colour VALUE (default true). */
      colorSlots?: boolean;
    };
    result: {
      id: string;
      name: string;
      fileName: string;
      path: string;
      slots: Array<{
        key: string;
        label: string;
        kind: 'text' | 'color' | 'number' | 'media';
        default?: string | number;
        mediaKinds?: string[];
        required: boolean;
        targetCount: number;
      }>;
      warnings: string[];
    };
  };
  /** Every valid .sgt in <project>/templates/, with its slots, so a UI can build a fill-in form. */
  list_templates: {
    args: Record<string, never>;
    result: {
      templates: Array<{
        name: string;
        id: string;
        description?: string;
        fileName: string;
        path: string;
        durationSeconds: number;
        design: { width: number; height: number };
        slots: Array<{
          key: string;
          label: string;
          kind: 'text' | 'color' | 'number' | 'media';
          default?: string | number;
          mediaKinds?: string[];
          required: boolean;
          targetCount: number;
        }>;
      }>;
      /** Files that are not valid templates, named with the reason rather than hidden. */
      invalid: Array<{ fileName: string; reason: string }>;
    };
  };
  /**
   * Which export encoders the local ffmpeg actually has (NVENC exists only
   * on NVIDIA machines with a matching driver). Probed once and cached for
   * the host's lifetime.
   *
   * `ffmpeg` describes the binary those answers came from — including the
   * case where there is no binary at all, which is an ordinary state in a
   * freshly installed app (docs/engineering/packaging.md). When
   * `ffmpeg.present` is false every encoder is false and `ffmpeg.reason`
   * says why, so a UI can explain rather than show four unexplained noes.
   * The field is additive: callers that only read `encoders` are unaffected.
   */
  get_export_capabilities: {
    args: Record<string, never>;
    result: {
      encoders: {
        x264: boolean;
        h264_nvenc: boolean;
        hevc_nvenc: boolean;
        vp9: boolean;
        /** Mastering: intra codecs the next application in the chain accepts. */
        prores: boolean;
        dnxhr: boolean;
        qtrle: boolean;
      };
      /**
       * The subset that can carry an alpha channel, in preference order.
       * Computed from the same probe, so a build missing `prores_ks` never
       * offers an alpha export it cannot produce.
       */
      alphaEncoders: string[];
      ffmpeg: {
        present: boolean;
        /** 'bundle' | 'env' | 'path' | 'missing' — where the binary came from. */
        source: string;
        path: string | null;
        version: string | null;
        /** 'lgpl' | 'gpl' | 'nonfree' | 'unknown', read off ffmpeg's own configuration line. */
        license: string;
        /** One line naming what was found, or what was looked for and missing. */
        summary: string;
        reason?: string;
      };
    };
  };
  /**
   * Lumetri's colour match (Doc 01 §4.5): measure a reference picture and a
   * target clip and return the Basic Correction that moves the target towards
   * the reference. ANALYSIS ONLY — it never touches the document; the caller
   * applies the returned params as an ordinary `color.basic` effect
   * (apply_edits add_effect / set_effect_params), so the match stays fully
   * editable afterwards. Deterministic: mean/std statistics of a 64px sample,
   * with `explain` carrying the reasoning behind every slider.
   */
  match_color: {
    args: {
      /** Clip to correct. */
      clipId: string;
      /** Reference clip on the timeline (mutually exclusive with referencePath). */
      referenceClipId?: string;
      /** Reference image/video file on disk (mutually exclusive with referenceClipId). */
      referencePath?: string;
      /** Timeline seconds to sample the reference clip at (default its midpoint). */
      referenceAtSeconds?: number;
      /** Timeline seconds to sample the target clip at (default its midpoint). */
      atSeconds?: number;
    };
    result: {
      params: { temperature: number; tint: number; exposure: number; contrast: number; saturation: number };
      explain: string[];
      reference: Record<string, number>;
      target: Record<string, number>;
      referenceAtSeconds: number;
      atSeconds: number;
    };
  };
  /** Store an uploaded .cube LUT under <project>/luts/ for color.lut effects. */
  import_lut: {
    args: { fileName: string; base64: string };
    result: { path: string; fileName: string };
  };
  list_luts: {
    args: Record<string, never>;
    result: { luts: Array<{ fileName: string; path: string }> };
  };
  /**
   * What THIS BUILD, on THIS MACHINE, can actually do.
   *
   * The single most important command for an agent, and the reason is the tool
   * budget: MCP hosts degrade past ~40–60 tools, so effects can never become
   * tools — they are `add_effect` with a `type` string. Claude therefore has no
   * way to discover that `solid.basic` takes a `color` except by being told,
   * and every effect added without being described here is one it cannot use.
   *
   * It also answers the machine-specific half — which models are installed,
   * whether ffmpeg is bundled or borrowed, which fonts carry Devanagari. That
   * is the "a mock must say it is a mock" rule turned into a command: an agent
   * can check what is real before promising a user a result.
   */
  describe_capabilities: {
    args: {
      /** Omit for everything. */
      section?:
        | 'effects'
        | 'transitions'
        | 'blendModes'
        | 'captionStyles'
        | 'shapes'
        | 'color'
        | 'machine';
      /** Effects only: narrow to one category. */
      category?: string;
      /** 'summary' omits per-param detail; the full effect list is ~4k tokens. */
      detail?: 'summary' | 'full';
    };
    result: {
      effects?: Array<{
        type: string;
        name: string;
        category: string;
        purpose: string;
        requiresLayerKind?: string;
        params?: Array<{
          id: string;
          type: string;
          purpose: string;
          min?: number;
          max?: number;
          default?: number | string;
          unit?: string;
          choices?: string[];
          /**
           * Whether animating this survives an EXPORT, and how — 'sendcmd' and
           * 'expression' are exact per frame, 'baked' takes the clip-midpoint
           * value and the export warns by name. Read from the renderer at call
           * time, never stored, so it cannot drift.
           */
          exportLane: 'sendcmd' | 'expression' | 'baked';
        }>;
      }>;
      transitions?: string[];
      blendModes?: string[];
      captionStyles?: string[];
      shapes?: string[];
      color?: {
        workingSpaces: string[];
        inputSpaces: string[];
        alphaModes: string[];
        bitDepths: number[];
        renderer: { bitDepth: number; workingSpace: string; blending: string; alphaMode: string };
        honesty: string;
      };
      machine?: {
        ffmpeg: { present: boolean; source: string; license: string; version: string | null };
        python: { aiWorker: boolean; path: string };
        models: Array<{ id: string; installed: boolean; requires: string }>;
        fonts: { dir: string | null; devanagari: boolean };
        encoders: Record<string, boolean>;
      };
    };
  };
  get_job_status: {
    args: { jobId: string };
    result: {
      state: 'queued' | 'running' | 'done' | 'error';
      progress: number;
      /** Job kind, e.g. "export", "transcribe", or an AiJobKind. */
      kind?: string;
      result?: unknown;
      error?: string;
    };
  };
  /**
   * GPU/backend environment report (`python -m sangam_ai.doctor --json`):
   * which interpreter the host spawns, onnxruntime distribution(s),
   * execution providers, rembg state, and targeted pip advice.
   */
  ai_doctor: {
    args: Record<string, never>;
    result: {
      pythonExecutable: string;
      pythonVersion: string;
      platform: string;
      ortVersion?: string;
      ortPackages: string;
      providers: string[];
      device: string;
      rembg: string;
      advice: string[];
    };
  };
  /**
   * Model weights on this machine (docs/engineering/packaging.md, blocker 3).
   * `ai_doctor` answers "can this environment run a model at all"; this
   * answers "which weights are on disk, how much room are they taking, and
   * how big is the one I have not downloaded yet". The two are meant to be
   * read together on the setup screen.
   *
   * `approxBytes` is null wherever the size is genuinely unknown — the
   * honesty rule: `sizeLabel` then says so in words rather than implying
   * something small. `bytesOnDisk` is always walked, never estimated.
   */
  list_models: {
    args: Record<string, never>;
    result: {
      root: string;
      /** No weights at all — the ordinary first-run state, not an error. */
      empty: boolean;
      totalBytesOnDisk: number;
      note: string;
      models: Array<{
        id: string;
        name: string;
        purpose: string;
        license: string;
        provider: string;
        requires: string;
        approxBytes: number | null;
        sizeSource: string;
        sizeLabel: string;
        installed: boolean;
        bytesOnDisk: number;
        absolutePaths: string[];
        /** Ids that share a cache directory with this one — deleting takes them too. */
        sharesStorageWith: string[];
        note?: string;
      }>;
    };
  };
  /**
   * Delete one model's weights. Refuses any path outside the models root.
   * Freed bytes are measured before the delete, so the number is real.
   */
  delete_model: {
    args: { id: string };
    result: { id: string; removed: string[]; freedBytes: number };
  };
  /**
   * "enhance", "background" and "tts" support estimates
   * (docs/engineering/ai-jobs.md). mediaId is required for every kind except
   * "tts", which synthesizes from a script and has no input media.
   */
  estimate_ai_job: {
    args: { kind: 'enhance' | 'background' | 'tts'; mediaId?: string; params: AiJobParams };
    result: {
      etaSeconds: number;
      backend: string;
      mode: string;
      device?: string;
      backendDetail?: string;
      model?: string;
      stride?: number;
      /** tts: FALSE means tone bursts would be generated, not speech. */
      speech?: boolean;
      /** tts: length of the voiceover this script would produce. */
      audioSeconds?: number;
      /** tts: word count of the script. */
      words?: number;
      /** tts: why this backend was (or was not) chosen. */
      note?: string;
    };
  };
  /** mediaId is required for every kind except "tts" (no input media). */
  run_ai_job: {
    args: { kind: AiJobKind; mediaId?: string; params: AiJobParams };
    result: { jobId: string };
  };
  snapshot_project: {
    args: { label: string };
    result: { snapshotId: string };
  };
  restore_snapshot: {
    args: { snapshotId: string };
    result: { ok: boolean };
  };
  undo: {
    args: Record<string, never>;
    result: { ok: boolean };
  };
  get_history: {
    args: Record<string, never>;
    result: { entries: Array<{ description: string; at: string }> };
  };
  check_health: {
    args: Record<string, never>;
    result: {
      ffmpeg: string;
      node: string;
      project: string | null;
      aiWorker: boolean;
      /**
       * WHERE the worker was looked for. Additive, and the reason it exists:
       * an installed app reported "the Python ai-worker is not installed" and
       * the only way to see that it had been searching for inside its own
       * asar was an MCP error message. A boolean cannot be diagnosed.
       */
      aiWorkerPath: string;
    };
  };
  /**
   * Cheap liveness poll for the UI: `seq` bumps on every document mutation
   * (from ANY client — the UI, the Claude panel, or Claude Desktop over MCP),
   * `visionSeq` bumps whenever a frame/contact-sheet is rendered for a client,
   * so the UI can refresh and show the "Claude is viewing this frame" chip
   * for edits it did not make itself.
   */
  poll_state: {
    args: Record<string, never>;
    result: { seq: number; visionSeq: number; project: string | null };
  };
  /**
   * Is the loopback command API — the thing an MCP client connects to —
   * listening, and can this build switch it?
   *
   * "Turn on the MCP server" is two halves (apps/desktop/src/host/mcp-bridge.ts):
   * Claude Desktop SPAWNS the stdio server itself and that process proxies onto
   * this port, so what the app owns is the port. This command reports it.
   *
   * `listening` is our own handle; `portResponding` is a real TCP probe, and
   * the two are separate fields on purpose — a flag that says "off" while
   * something still answers on 5175 would be a lie about a security boundary.
   */
  get_mcp_status: {
    args: Record<string, never>;
    result: {
      /** False in a process with no bridge (headless tests, the standalone server). */
      supported: boolean;
      listening: boolean;
      /** Always 127.0.0.1 — never configurable, see the bridge's threat model §1. */
      host: string;
      port: number;
      /** Exactly what belongs in SANGAM_CONNECT_URL, or null while stopped. */
      url: string | null;
      canToggle: boolean;
      /** Why the switch is unavailable. Shown verbatim, never paraphrased. */
      reason?: string;
      /**
       * How THIS app's window reaches the engine. 'http' means the browser dev
       * host is serving the UI through the very server being asked about, so
       * closing it would sever the app's own connection — and the host refuses
       * to, whatever the UI thinks.
       */
      uiTransport: 'ipc' | 'http' | 'none';
      portResponding: boolean;
      /** Something answers on the port and it is not us (a stale host). */
      portHeldByOther: boolean;
      lastError?: string;
    };
  };
  /**
   * Open or close the loopback command API.
   *
   * DELIBERATELY NOT AN MCP TOOL, and not in `HOST_SCRIPT_COMMANDS`: an agent
   * must never be able to turn its own access on. The enable direction is also
   * unreachable over HTTP by construction — when the port is shut there is
   * nothing to call — so re-opening always takes the app window or a restart.
   *
   * `verified` reports a real TCP probe taken after the change: a stop that
   * could not be confirmed refused says so rather than claiming success.
   */
  set_mcp_enabled: {
    args: { enabled: boolean };
    result: CommandMap['get_mcp_status']['result'] & { verified: boolean };
  };
  /**
   * The exact Claude Desktop entry for THIS installation — absolute launcher
   * path, the runtime that will run it, the real port — plus where that
   * client's config file lives and what is already in it.
   *
   * Read-only. It reports `otherServerCount` rather than the other servers
   * themselves: the UI only needs to promise they are kept, and their names
   * and API keys are none of Sangam's business.
   */
  get_mcp_client_config: {
    args: Record<string, never>;
    result: {
      serverName: string;
      /** The address the entry points at, whether or not it is open right now. */
      connectUrl: string;
      port: number;
      listening: boolean;
      platform: string;
      configDir: string | null;
      configPath: string | null;
      configDirExists: boolean;
      configFileExists: boolean;
      otherServerCount: number;
      /** The file already names a "sangam" server. */
      alreadyConfigured: boolean;
      /** …and it already matches exactly what we would write. */
      upToDate: boolean;
      entry: { command: string; args: string[]; env: Record<string, string> } | null;
      /** The whole file shape, pretty-printed, ready to copy. Null with no launcher. */
      snippet: string | null;
      launcher: { path: string; source: string; built: boolean } | null;
      /** Can install_mcp_client_config run right now? */
      canInstall: boolean;
      /** Why not — verbatim. */
      blockedReason?: string;
      /** Everything true about this setup that the user has to know. */
      notes: string[];
    };
  };
  /**
   * Merge the entry into Claude Desktop's own config file.
   *
   * The caller supplies NO content — only `confirmPath`, which must equal the
   * path `get_mcp_client_config` just reported. That is what makes "show the
   * exact file, require an explicit click" a host-enforced guarantee instead
   * of a UI convention. Merges (never overwrites), backs up first, and refuses
   * outright if the existing file does not parse.
   */
  install_mcp_client_config: {
    args: { confirmPath: string };
    result: {
      path: string;
      /** Timestamped copy of the file as it was; null when there was no file. */
      backupPath: string | null;
      createdFile: boolean;
      replacedExisting: boolean;
      otherServersKept: number;
      serverName: string;
      entry: { command: string; args: string[]; env: Record<string, string> };
    };
  };
  /**
   * What shell is this window running in, and what can it therefore do?
   *
   * UI-ONLY, like get_media_thumbnail and get_waveform: neither MCP mode
   * registers it and it is not in `HOST_SCRIPT_COMMANDS`. An agent has no use
   * for it — it never draws a first-run panel — and the one capability it
   * describes (a native modal folder picker) is deliberately NOT on the
   * command API at all. The picker rides its own Electron IPC channel
   * (`sangam:pick-directory`, electron/preload.cjs) precisely so that nothing
   * reaching the loopback HTTP server can pop a modal dialog on the user's
   * screen.
   *
   * The window asks the HOST rather than sniffing for `window.sangam` because
   * these are facts about the PROCESS, and the process is the only thing that
   * knows them (apps/desktop/src/host/shell.ts, and the `uiTransport`
   * precedent it derives).
   */
  get_shell_info: {
    args: Record<string, never>;
    result: {
      /** 'unknown' in a process that declared nothing — tests, embedders. */
      kind: 'electron' | 'browser' | 'unknown';
      /** True only when a native folder chooser really is behind the bridge. */
      canPickDirectory: boolean;
      /** Where this machine keeps projects, or null when it cannot be worked out. */
      projectsDir: string | null;
      /** A free `<projectsDir>/Sangam Project N` — suggested, never imposed. */
      suggestedProjectDir: string | null;
      /**
       * A directory named by SANGAM_PROJECT_DIR. It beats "reopen the last
       * project": when the environment says which project to open, the app
       * must not quietly open a different one.
       */
      envProjectDir: string | null;
      /** Why that directory is not open. The shell has already finished trying. */
      envProjectError: string | null;
      /** The project open right now, or null. Same field poll_state reports. */
      project: string | null;
    };
  };
  /**
   * Look at directories WITHOUT opening them — what the recent-projects list
   * needs so it can prune entries whose folder is gone instead of showing dead
   * links, and what "New project…" uses to notice that the chosen folder
   * already holds a project before it tries to create one over it.
   *
   * UI-only, and read-only: it stats and parses, it never mutates and never
   * changes the active session. Recents live in the person's browser storage
   * (src/ui/prefs.ts, beside the language and UI-scale settings), and a browser
   * cannot stat a folder — this is the host half of that.
   */
  probe_project_dirs: {
    args: { directories: string[] };
    result: {
      projects: Array<{
        /** Resolved absolute path — what the caller passed, canonicalized. */
        directory: string;
        state: 'ok' | 'missing' | 'not_a_project' | 'unreadable';
        /** The project's own name when project.sangam parsed; else null. */
        name: string | null;
        /** project.sangam's mtime, ISO 8601, or null. */
        modified: string | null;
        /** Present only on 'unreadable', and says what went wrong. */
        message?: string;
      }>;
    };
  };
  /** Serve a project-relative file (media previews) as base64 — dev-host only helper. */
  read_preview_file: {
    args: { path: string };
    result: { base64: string; mimeType: string };
  };
  /**
   * Update an existing effect's params in place (Color workspace only — see
   * apps/desktop/src/ui/hooks/useClipEffects.ts). The engine has no
   * "replace effect params" edit op, so apply_edits' add_effect covers
   * first-create only; this small additive command covers every update after
   * that without stacking duplicate effects. (Removal goes through the normal
   * apply_edits remove_effect op.)
   */
  set_effect_params: {
    args: { effectId: string; params: Record<string, number | string | boolean> };
    result: { ok: boolean };
  };
}

export type CommandName = keyof CommandMap;

export interface CommandRequest<C extends CommandName = CommandName> {
  cmd: C;
  args: CommandMap[C]['args'];
}

export interface CommandError {
  error: { code: string; message: string; issues?: unknown };
}

export type CommandResponse<C extends CommandName> = CommandMap[C]['result'] | CommandError;

export function isCommandError(value: unknown): value is CommandError {
  return typeof value === 'object' && value !== null && 'error' in value;
}
