/**
 * CONTROL EFFECTS and parameter links — the rigging primitive.
 *
 * `feature-spec.md` §12.8 puts this first among the animation gaps: "the
 * rigging primitive. Without them expressions can compute but nothing can be
 * *exposed* — and live templates are impossible." A `.sgt` today can swap text
 * and colours; a PARAMETRIC template — one "Speed" knob driving three
 * animations, one "Brand" swatch driving five layers — needs somewhere for
 * that knob to live.
 *
 * ── WHY THIS IS NOT AN EXPRESSION LANGUAGE ────────────────────────────────
 *
 * After Effects wires a rig with JavaScript:
 * `thisComp.layer("Rig").effect("Speed")("Slider")`. That is enormously
 * powerful and it is a whole language to specify, sandbox, version and get
 * wrong — inside a document format that is FINAL FROM DAY ONE. The same
 * reasoning already rejected an expression language for `.sgfx` guards.
 *
 * So a link is declarative and affine:
 *
 *     driven = control * scale + offset
 *
 * That covers what a rig actually does: scale a value, invert it, offset it,
 * share it. Expressions remain the 2.0 item they always were, and when they
 * arrive they can read the same controls.
 *
 * ── CYCLES ARE IMPOSSIBLE BY CONSTRUCTION ─────────────────────────────────
 *
 * A link's source MUST be a `control.*` effect, and a control effect is never
 * itself driven (`applyLinks` skips them, and `set_param_link` refuses them as
 * a target). So there is no graph to walk, no depth limit to pick, and no
 * cycle to detect at render time — the one class of bug a rigging feature
 * usually ships with.
 */

import { isControlEffect, type Effect, type SangamDocument } from '@sangam/formats';

export class RigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The value a control exposes, or undefined when it exposes none. */
export function controlValue(
  control: Effect,
  source = 'value',
): number | string | boolean | undefined {
  return control.params[source];
}

/**
 * An effect with its LINKED params replaced by the controls driving them.
 *
 * A lens, not a rewrite: `effect.params` still holds the value the user last
 * typed, so removing the link restores it. That is why this is applied at
 * render time rather than written into the document — a linked param that
 * overwrote its own storage would lose the fallback the moment somebody
 * unlinked it.
 *
 * Anything that cannot be resolved is LEFT ALONE rather than zeroed: a missing
 * control, a source param that is not there, a numeric map over a colour. A
 * layer that quietly went black because a rig was half-built is worse than one
 * that kept its own value.
 */
export function applyLinks(doc: SangamDocument, effect: Effect): Effect {
  const links = effect.links;
  if (links === undefined || links.length === 0) return effect;
  // A control is never itself driven — that is what keeps the graph one deep.
  if (isControlEffect(effect.type)) return effect;

  let params: Record<string, number | string | boolean> | undefined;
  for (const link of links) {
    const control = doc.effects[link.effect];
    if (!control || !isControlEffect(control.type)) continue;
    const raw = controlValue(control, link.source ?? 'value');
    if (raw === undefined) continue;

    const stored = effect.params[link.param];
    let next: number | string | boolean;
    if (typeof raw === 'number') {
      next = raw * (link.scale ?? 1) + (link.offset ?? 0);
    } else if (typeof stored === 'boolean' && typeof raw === 'string') {
      // A checkbox control exposes the strings "on"/"off" — that is what the
      // catalogue declares and what a template's boolean slot writes — so
      // driving a genuinely boolean param means converting, not passing a
      // string where a flag belongs.
      next = raw === 'on';
    } else {
      // Colours and choices pass through untouched. Scaling a hex string is
      // not a thing, and silently dropping the value would be worse than
      // ignoring a scale nobody should have set.
      next = raw;
    }
    // A type mismatch LEAVES THE PARAM ALONE. A colour control wired to a font
    // size would otherwise write "#E5484D" into a number and the layer would
    // render as if the size were zero — a rig half-built is a thing people do,
    // and the honest result is the value they last typed, not a black frame.
    if (stored !== undefined && typeof stored !== typeof next) continue;
    params ??= { ...effect.params };
    params[link.param] = next;
  }
  return params === undefined ? effect : { ...effect, params };
}

/** Every control effect in the document, in id order. */
export function controlEffects(doc: SangamDocument): Effect[] {
  return Object.values(doc.effects).filter((e) => isControlEffect(e.type));
}

/**
 * Human-readable name for a control, for a panel or a template slot label.
 *
 * The `label` param when the designer set one, and the id otherwise — never a
 * generated "Control 3", because a rig with four sliders called Control 1..4
 * is a rig nobody can use.
 */
export function controlLabel(control: Effect): string {
  const label = control.params['label'];
  return typeof label === 'string' && label.trim() !== '' ? label.trim() : control.id;
}
