/**
 * `describe_capabilities`, composed once.
 *
 * Two processes answer this question — the desktop host (which knows about
 * installed models, resolved fonts and probed encoders) and the standalone MCP
 * server (which knows about itself). If each composed the catalogue on its own,
 * Claude would get different vocabularies depending on which one it was talking
 * to, which is precisely the two-paths failure the one-command-API rule exists
 * to prevent.
 *
 * So the CATALOGUE half lives here and both call it. Only the MACHINE half
 * differs, because the two really do know different things, and each says which
 * it is rather than pretending to a completeness it does not have.
 */

import {
  BLEND_MODES,
  CAPTION_STYLES,
  SHAPE_KINDS,
  TRACK_MATTE_MODES,
  TRANSITION_KINDS,
} from '@sangam/formats';
import { RENDERER_COLOR, allEffectSpecs, exportLane, sgfxLoadReport } from '@sangam/engine';
import { WORKING_SPACES, INPUT_SPACES, ALPHA_MODES, BIT_DEPTHS } from '@sangam/formats';

export interface DescribeArgs {
  section?: string | undefined;
  category?: string | undefined;
  detail?: string | undefined;
}

export interface ParamDescription {
  id: string;
  type: string;
  purpose: string;
  min?: number;
  max?: number;
  default?: number | string;
  unit?: string;
  choices?: string[];
  /**
   * Whether animating this survives an export, and how. NOT stored in the
   * catalogue — read from the renderer at call time, so the answer cannot
   * drift from what the export actually does.
   */
  exportLane: 'sendcmd' | 'expression' | 'baked';
}

export interface EffectDescription {
  type: string;
  name: string;
  category: string;
  purpose: string;
  requiresLayerKind?: string;
  /**
   * Present only for a `.sgfx` loaded from a folder on THIS machine, naming
   * it. Its absence means the effect ships with Sangam and will be there
   * everywhere; do not promise a user an effect that carries a source without
   * saying it is local to them.
   */
  source?: string;
  params?: ParamDescription[];
}

export interface CatalogueSections {
  effects?: EffectDescription[];
  transitions?: string[];
  /**
   * The four ways one layer can cut another. Listed beside blend modes
   * because an agent choosing how to combine two layers is choosing between
   * exactly these two vocabularies.
   */
  trackMatteModes?: string[];
  blendModes?: string[];
  captionStyles?: string[];
  shapes?: string[];
  /**
   * The user's effects folder, and what it did. Present in the `effects`
   * section because a pack that did not load is a question about effects, and
   * the answer has to be somewhere an agent can read it — "my effect does not
   * appear" is otherwise unanswerable without a log file.
   */
  effectsFolder?: {
    dir: string | null;
    loaded: number;
    rejected: Array<{ file: string; code: string; message: string }>;
    note: string;
  };
  color?: {
    /** What a document may DECLARE. The format carries all of these. */
    workingSpaces: string[];
    inputSpaces: string[];
    alphaModes: string[];
    bitDepths: number[];
    /** What the renderer ACTUALLY does, which is not the same thing. */
    renderer: { bitDepth: number; workingSpace: string; blending: string; alphaMode: string };
    /** Said plainly, because an agent must not promise a pipeline that is absent. */
    honesty: string;
  };
}

/**
 * The parts of the answer that depend only on this BUILD, not this machine.
 *
 * `detail: 'summary'` drops per-param detail: the full effect list is a few
 * thousand tokens and an agent deciding *which* effect to reach for does not
 * need every range to make that choice.
 */
export function catalogueSections(args: DescribeArgs): CatalogueSections {
  const { section, category } = args;
  const full = args.detail !== 'summary';
  const want = (s: string): boolean => section === undefined || section === s;
  const out: CatalogueSections = {};

  if (want('effects')) {
    // allEffectSpecs(), NOT the hand-written array: it folds in every
    // registered `.sgfx` manifest. Reading the array directly shipped fourteen
    // effects that rendered correctly and were invisible to Claude, which is
    // the exact failure describe_capabilities exists to prevent — caught by
    // asking the running server for category 'blur' and getting [].
    out.effects = allEffectSpecs().filter(
      (e) => category === undefined || e.category === category,
    ).map((e) => ({
      type: e.type,
      name: e.name,
      category: e.category,
      purpose: e.purpose,
      ...(e.requiresLayerKind !== undefined ? { requiresLayerKind: e.requiresLayerKind } : {}),
      ...(e.source !== undefined ? { source: e.source } : {}),
      ...(full
        ? {
            params: e.params.map((p) => ({
              id: p.id,
              type: p.type,
              purpose: p.purpose,
              ...(p.min !== undefined ? { min: p.min } : {}),
              ...(p.max !== undefined ? { max: p.max } : {}),
              ...(p.default !== undefined ? { default: p.default } : {}),
              ...(p.unit !== undefined ? { unit: p.unit } : {}),
              ...(p.choices !== undefined ? { choices: [...p.choices] } : {}),
              exportLane: exportLane(e.type, p.id),
            })),
          }
        : {}),
    }));
  }
  if (want('effects')) {
    const report = sgfxLoadReport();
    out.effectsFolder = {
      dir: report.dir,
      loaded: report.loaded.length,
      rejected: report.rejected.map((r) => ({ ...r })),
      note:
        report.dir === null
          ? 'No effects folder configured, so every effect above ships with Sangam. Set ' +
            'SANGAM_SGFX_DIR, or drop .sgfx files in <userData>/effects, to add your own.'
          : `Effects loaded from ${report.dir}. Anything with a "source" exists only on this ` +
            'machine — a project using it will render without that effect elsewhere.',
    };
  }
  if (want('transitions')) out.transitions = [...TRANSITION_KINDS];
  if (want('trackMatteModes')) out.trackMatteModes = [...TRACK_MATTE_MODES];
  if (want('blendModes')) out.blendModes = [...BLEND_MODES];
  if (want('captionStyles')) out.captionStyles = [...CAPTION_STYLES];
  if (want('shapes')) out.shapes = [...SHAPE_KINDS];
  if (want('color')) {
    out.color = {
      workingSpaces: [...WORKING_SPACES],
      inputSpaces: [...INPUT_SPACES],
      alphaModes: [...ALPHA_MODES],
      bitDepths: [...BIT_DEPTHS],
      renderer: { ...RENDERER_COLOR },
      honesty:
        'PARTLY HONOURED now, and the split matters. REAL: the working space and the delivery ' +
        'space (transfer and primaries, via zscale), the working BIT DEPTH (8/16/32), and ' +
        'per-source INPUT transforms — HLG and PQ natively, and S-Log3, V-Log and C-Log3 decoded ' +
        'from the manufacturers’ published curves. NOT REAL: linear blending (the transforms are ' +
        'right and tested, but the ffmpeg compositor forces every layer to yuva444p before ' +
        'overlaying, which undoes them — it waits for the wgpu path); the YUV MATRIX on delivery ' +
        '(still the encoder default, BT.709 at HD); premultiplied alpha; and ACEScct’s own curve ' +
        'and AP1 primaries, which zscale does not have. A document that declares NOTHING gets no ' +
        'transform at all, deliberately. Every export names exactly which declarations it could ' +
        'not meet — read those rather than assuming, and do not tell a user they have an ACES or ' +
        'HDR pipeline.',
    };
  }
  return out;
}

/** True when the caller asked for the machine half (or for everything). */
export function wantsMachine(args: DescribeArgs): boolean {
  return args.section === undefined || args.section === 'machine';
}
