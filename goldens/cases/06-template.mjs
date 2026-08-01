/**
 * `.sgt` template instantiation (Doc 01 §6, the .mogrt equivalent).
 *
 * A hand-authored template — the shape a downloaded marketplace file would
 * have — is instantiated at 1s into a project that has never seen it, with all
 * three slot kinds filled: a MEDIA slot pointing at the project's own footage,
 * a TEXT slot replacing the design's placeholder copy, and a COLOUR slot
 * re-branding the card.
 *
 * The recorded frame is the only test that can catch a template that
 * instantiates into a structurally valid document but draws the wrong picture:
 * a crop that did not travel, a colour slot written into the wrong param, an
 * animation left pointing at the design's own effect id instead of this
 * instance's. At 2.0s the card's animated opacity is exactly half way through
 * its 2s fade, so the animation being instantiated is visible too.
 */

import { fromSeconds as t } from '@sangam/formats';

const rt = (num, den = 1) => ({ num, den });

/** A lower-third card: cropped footage, a colour card, a title over it. */
const TEMPLATE = {
  version: 1,
  kind: 'sangam.template',
  id: 'sgt_goldencase',
  name: 'Golden lower third',
  description: 'Cropped footage with a coloured card and a title.',
  design: { width: 640, height: 360, fps: rt(30, 1) },
  dur: rt(3, 1),
  tracks: [
    { id: 'tt_bg', kind: 'video', name: 'V1', clips: ['tc_bg'] },
    { id: 'tt_card', kind: 'video', name: 'V2', clips: ['tc_card'] },
    { id: 'tt_title', kind: 'video', name: 'V3', clips: ['tc_title'] },
  ],
  clips: {
    tc_bg: {
      id: 'tc_bg',
      track: 'tt_bg',
      source: { slot: 'sl_footage' },
      in: rt(1, 1),
      dur: rt(3, 1),
      start: rt(0, 1),
      fx: [],
      // A revealing crop: the layer below must show around it.
      crop: { left: 0.18, top: 0.18, right: 0.18, bottom: 0.18, radius: 32 },
      speed: rt(1, 1),
      volume: 1,
    },
    tc_card: {
      id: 'tc_card',
      track: 'tt_card',
      source: { virtual: 'shape' },
      in: rt(0, 1),
      dur: rt(3, 1),
      start: rt(0, 1),
      fx: ['tfx_card'],
      speed: rt(1, 1),
      volume: 1,
    },
    tc_title: {
      id: 'tc_title',
      track: 'tt_title',
      source: { virtual: 'text' },
      in: rt(0, 1),
      dur: rt(3, 1),
      start: rt(0, 1),
      fx: ['tfx_title'],
      speed: rt(1, 1),
      volume: 1,
    },
  },
  effects: {
    tfx_card: {
      id: 'tfx_card',
      type: 'shape.basic',
      params: {
        shape: 'rectangle',
        width: 420,
        height: 88,
        x: 0,
        y: 108,
        rotation: 0,
        opacity: 100,
        fillColor: '0xE5484D',
        fillOpacity: 100,
        strokeColor: '0xFFFFFF',
        strokeWidth: 0,
        radiusTopLeft: 14,
        radiusTopRight: 14,
        radiusBottomRight: 14,
        radiusBottomLeft: 14,
        points: 5,
        innerRadius: 45,
      },
    },
    tfx_title: {
      id: 'tfx_title',
      type: 'text.basic',
      params: {
        text: 'Your name here',
        fontSize: 44,
        color: '0xFFFFFF',
        x: 0,
        y: 108,
        opacity: 100,
        borderWidth: 0,
        borderColor: '0x000000',
      },
    },
  },
  animations: {
    // 2s fade on the card, so the frame at clip-relative 1.0s is half way up.
    tan_cardfade: {
      id: 'tan_cardfade',
      effect: 'tfx_card',
      param: 'opacity',
      keyframes: [
        { t: rt(0, 1), value: 0, ease: 'linear' },
        { t: rt(2, 1), value: 100, ease: 'linear' },
      ],
    },
  },
  slots: [
    {
      id: 'sl_footage',
      key: 'footage',
      label: 'Footage',
      kind: 'media',
      clips: ['tc_bg'],
      mediaKinds: ['video'],
    },
    {
      id: 'sl_headline',
      key: 'headline',
      label: 'Headline',
      kind: 'text',
      default: 'Your name here',
      targets: [{ effect: 'tfx_title', param: 'text' }],
    },
    {
      id: 'sl_accent',
      key: 'accent',
      label: 'Accent',
      kind: 'color',
      default: '0xE5484D',
      targets: [{ effect: 'tfx_card', param: 'fillColor' }],
    },
  ],
};

export const name = 'template';
export const settings = { width: 640, height: 360, fps: { num: 30, den: 1 }, sampleRate: 48000 };
export const media = { bars: 'bars.mp4', grad: 'gradient.mp4' };

export function* build({ media, ids }) {
  yield { label: 'background track', ops: [{ op: 'add_track', kind: 'video' }], names: ['v1'] };
  yield {
    label: 'gradient background',
    ops: [{ op: 'add_clip', track: ids.v1, media: media.grad, start: t(0), in: t(0), dur: t(5) }],
  };
  yield {
    label: 'instantiate the template with all three slot kinds filled',
    ops: [
      {
        op: 'instantiate_template',
        template: TEMPLATE,
        at: t(1),
        values: { footage: media.bars, headline: 'Sangam', accent: '0x2266EE' },
      },
    ],
  };
}

export const frames = [2.0];
