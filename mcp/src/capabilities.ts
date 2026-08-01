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
  TRANSITION_KINDS,
} from '@sangam/formats';
import { EFFECT_CATALOG, exportLane } from '@sangam/engine';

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
  params?: ParamDescription[];
}

export interface CatalogueSections {
  effects?: EffectDescription[];
  transitions?: string[];
  blendModes?: string[];
  captionStyles?: string[];
  shapes?: string[];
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
    out.effects = EFFECT_CATALOG.filter(
      (e) => category === undefined || e.category === category,
    ).map((e) => ({
      type: e.type,
      name: e.name,
      category: e.category,
      purpose: e.purpose,
      ...(e.requiresLayerKind !== undefined ? { requiresLayerKind: e.requiresLayerKind } : {}),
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
  if (want('transitions')) out.transitions = [...TRANSITION_KINDS];
  if (want('blendModes')) out.blendModes = [...BLEND_MODES];
  if (want('captionStyles')) out.captionStyles = [...CAPTION_STYLES];
  if (want('shapes')) out.shapes = [...SHAPE_KINDS];
  return out;
}

/** True when the caller asked for the machine half (or for everything). */
export function wantsMachine(args: DescribeArgs): boolean {
  return args.section === undefined || args.section === 'machine';
}
