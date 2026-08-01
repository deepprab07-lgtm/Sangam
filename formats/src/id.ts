/**
 * Stable ID generation. IDs are short, URL-safe, and prefixed by entity kind
 * so a human or an LLM reading the document can tell what an ID refers to.
 */

import { randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZabcdefghjkmnpqrstvwxyz23456789';

function shortId(length = 8): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
  }
  return out;
}

export const newMediaId = (): `m_${string}` => `m_${shortId()}`;
export const newTrackId = (): `t_${string}` => `t_${shortId()}`;
export const newClipId = (): `c_${string}` => `c_${shortId()}`;
export const newEffectId = (): `fx_${string}` => `fx_${shortId()}`;
export const newCaptionTrackId = (): `cap_${string}` => `cap_${shortId()}`;
export const newCaptionItemId = (): `w_${string}` => `w_${shortId()}`;
export const newTransitionId = (): `tr_${string}` => `tr_${shortId()}`;
export const newAnimationId = (): `anim_${string}` => `anim_${shortId()}`;
export const newMarkerId = (): `mk_${string}` => `mk_${shortId()}`;
export const newLinkId = (): `lk_${string}` => `lk_${shortId()}`;
export const newSequenceId = (): `s_${string}` => `s_${shortId()}`;
export const newProjectId = (): string => `proj_${shortId(10)}`;

// `.sgt` template ids live in their own namespace so a template-local id can
// never be confused with a document id — instantiation remaps every one of
// them, and a mix-up would silently point two instances at one effect.
export const newTemplateId = (): `sgt_${string}` => `sgt_${shortId(10)}`;
export const newTemplateTrackId = (): `tt_${string}` => `tt_${shortId()}`;
export const newTemplateClipId = (): `tc_${string}` => `tc_${shortId()}`;
export const newTemplateEffectId = (): `tfx_${string}` => `tfx_${shortId()}`;
export const newTemplateAnimationId = (): `tan_${string}` => `tan_${shortId()}`;
export const newTemplateTransitionId = (): `ttr_${string}` => `ttr_${shortId()}`;
export const newSlotId = (): `sl_${string}` => `sl_${shortId()}`;
