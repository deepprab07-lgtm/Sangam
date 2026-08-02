/**
 * JSON Schema (draft 2020-12) for the .sangam document, format version 2.
 * The schema is the wire contract: the engine refuses to load or persist any
 * document that does not validate, and returns machine-readable errors an
 * agent can act on.
 *
 * v1 documents are converted by migrateDocument() BEFORE they reach this
 * schema, so there is exactly one shape to validate and one shape in memory.
 */

const rationalTime = {
  type: 'object',
  properties: {
    num: { type: 'integer' },
    den: { type: 'integer', minimum: 1 },
  },
  required: ['num', 'den'],
  additionalProperties: false,
} as const;

const nonNegativeRationalTime = {
  type: 'object',
  properties: {
    num: { type: 'integer', minimum: 0 },
    den: { type: 'integer', minimum: 1 },
  },
  required: ['num', 'den'],
  additionalProperties: false,
} as const;

const positiveRationalTime = {
  type: 'object',
  properties: {
    num: { type: 'integer', minimum: 1 },
    den: { type: 'integer', minimum: 1 },
  },
  required: ['num', 'den'],
  additionalProperties: false,
} as const;

const projectSettings = {
  type: 'object',
  properties: {
    width: { type: 'integer', minimum: 16, maximum: 16384 },
    height: { type: 'integer', minimum: 16, maximum: 16384 },
    fps: positiveRationalTime,
    sampleRate: { type: 'integer', enum: [44100, 48000, 96000] },
    /** Timecode of the sequence's first frame; `;` = drop frame. */
    startTimecode: { type: 'string', pattern: '^\\d{2,3}:[0-5]\\d:[0-5]\\d[:;.]\\d{2,3}$' },
    // Colour, reserved ahead of the machinery (types.ts explains why). Every
    // one is optional and absent means what this build already does, so a
    // document written before they existed stays valid.
    bitDepth: { type: 'integer', enum: [8, 16, 32] },
    workingSpace: { enum: ['rec709', 'srgb', 'rec2020', 'acescct'] },
    outputSpace: { enum: ['rec709', 'srgb', 'rec2020', 'acescct'] },
    linearBlending: { type: 'boolean' },
  },
  required: ['width', 'height', 'fps', 'sampleRate'],
  additionalProperties: false,
} as const;

const trackSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^t_[A-Za-z0-9]+$' },
    kind: { enum: ['video', 'audio'] },
    name: { type: 'string' },
    clips: {
      type: 'array',
      items: { type: 'string', pattern: '^c_[A-Za-z0-9]+$' },
    },
    muted: { type: 'boolean' },
    locked: { type: 'boolean' },
    // Additive: absent means false everywhere.
    solo: { type: 'boolean' },
    targeted: { type: 'boolean' },
    // The mixer (audio tracks). All additive; absent = unity, centre, master.
    gainDb: { type: 'number', minimum: -96, maximum: 24 },
    pan: { type: 'number', minimum: -100, maximum: 100 },
    fx: { type: 'array', items: { type: 'string', pattern: '^fx_[A-Za-z0-9]+$' } },
    output: { type: 'string', pattern: '^t_[A-Za-z0-9]+$' },
    bus: { type: 'boolean' },
  },
  required: ['id', 'kind', 'name', 'clips', 'muted', 'locked'],
  additionalProperties: false,
} as const;

const captionTrackSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', pattern: '^cap_[A-Za-z0-9]+$' },
    style: {
      enum: ['karaoke_fill', 'word_pop', 'bold_chunk', 'minimal', 'bounce', 'neon_glow', 'typewriter', 'lyric'],
    },
    lang: { type: 'string', minLength: 2 },
    verticalPosition: { type: 'number', minimum: 0, maximum: 1 },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^w_[A-Za-z0-9]+$' },
          text: { type: 'string' },
          start: nonNegativeRationalTime,
          dur: nonNegativeRationalTime,
          line: { type: 'integer', minimum: 0 },
        },
        required: ['id', 'text', 'start', 'dur', 'line'],
        additionalProperties: false,
      },
    },
  },
  required: ['id', 'style', 'lang', 'items', 'verticalPosition'],
  additionalProperties: false,
} as const;

const marksSchema = {
  type: 'object',
  properties: {
    in: nonNegativeRationalTime,
    out: nonNegativeRationalTime,
  },
  additionalProperties: false,
} as const;

export const SANGAM_SCHEMA_V2 = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://sangam.video/schemas/sangam-v2.json',
  title: 'Sangam project document v2',
  type: 'object',
  properties: {
    version: { const: 2 },
    id: { type: 'string', minLength: 1 },
    name: { type: 'string' },
    sequences: {
      type: 'object',
      minProperties: 1,
      propertyNames: { pattern: '^s_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^s_[A-Za-z0-9]+$' },
          name: { type: 'string' },
          settings: projectSettings,
          tracks: { type: 'array', items: trackSchema },
          captionTracks: { type: 'array', items: captionTrackSchema },
          marks: marksSchema,
          /** false = the format was chosen; the first clip must not reshape it. */
          autoConform: { type: 'boolean' },
        },
        required: ['id', 'name', 'settings', 'tracks', 'captionTracks'],
        additionalProperties: false,
      },
    },
    activeSequence: { type: 'string', pattern: '^s_[A-Za-z0-9]+$' },
    media: {
      type: 'object',
      propertyNames: { pattern: '^m_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^m_[A-Za-z0-9]+$' },
          path: { type: 'string', minLength: 1 },
          kind: { enum: ['video', 'audio', 'image', 'adjustment', 'text', 'shape', 'solid', 'sequence'] },
          dur: nonNegativeRationalTime,
          width: { type: 'integer', minimum: 1 },
          height: { type: 'integer', minimum: 1 },
          fps: positiveRationalTime,
          hasAudio: { type: 'boolean' },
          proxy: { type: 'string' },
          /** File size at import; the relink disambiguator. See types.ts. */
          sizeBytes: { type: 'integer', minimum: 0 },
          /** SMPTE source timecode at the first frame; `;` = drop frame. */
          startTimecode: { type: 'string', pattern: '^\\d{2,3}:[0-5]\\d:[0-5]\\d[:;.]\\d{2,3}$' },
          inputSpace: {
            enum: ['unknown', 'rec709', 'srgb', 'slog3', 'vlog', 'clog3', 'hlg', 'pq'],
          },
          alphaMode: { enum: ['straight', 'premultiplied'] },
          /** Set exactly when kind === 'sequence': the nested timeline. */
          sequence: { type: 'string', pattern: '^s_[A-Za-z0-9]+$' },
        },
        required: ['id', 'path', 'kind', 'dur', 'hasAudio'],
        additionalProperties: false,
      },
    },
    clips: {
      type: 'object',
      propertyNames: { pattern: '^c_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^c_[A-Za-z0-9]+$' },
          track: { type: 'string', pattern: '^t_[A-Za-z0-9]+$' },
          media: { type: 'string', pattern: '^m_[A-Za-z0-9]+$' },
          in: nonNegativeRationalTime,
          dur: positiveRationalTime,
          start: nonNegativeRationalTime,
          fx: {
            type: 'array',
            items: { type: 'string', pattern: '^fx_[A-Za-z0-9]+$' },
          },
          crop: {
            type: 'object',
            properties: {
              left: { type: 'number', minimum: 0, maximum: 1 },
              top: { type: 'number', minimum: 0, maximum: 1 },
              right: { type: 'number', minimum: 0, maximum: 1 },
              bottom: { type: 'number', minimum: 0, maximum: 1 },
              radius: { type: 'number', minimum: 0 },
              feather: { type: 'number', minimum: 0 },
              zoom: { type: 'boolean' },
            },
            required: ['left', 'top', 'right', 'bottom', 'radius'],
            additionalProperties: false,
          },
          blend: {
            enum: [
              'normal','darken','multiply','color_burn','lighten','screen','color_dodge','add','overlay',
              'soft_light','hard_light','vivid_light','linear_light','pin_light','hard_mix','hard_overlay',
              'difference','exclusion','subtract','divide','negation','glow','reflect','freeze','heat',
              'phoenix','average','geometric','harmonic','grain_merge','grain_extract','stain','bleach',
              'extremity','soft_difference','interpolate','and','or','xor',
            ],
          },
          mask: {
            type: 'object',
            properties: {
              shape: { enum: ['rect', 'ellipse'] },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              width: { type: 'number', minimum: 0, maximum: 1 },
              height: { type: 'number', minimum: 0, maximum: 1 },
              feather: { type: 'number', minimum: 0 },
              inverted: { type: 'boolean' },
            },
            required: ['shape', 'x', 'y', 'width', 'height'],
            additionalProperties: false,
          },
          /** Another clip in this sequence cuts this one. See types.ts. */
          trackMatte: {
            type: 'object',
            properties: {
              source: { type: 'string', pattern: '^c_[A-Za-z0-9]+$' },
              mode: { enum: ['alpha', 'alpha_inverted', 'luma', 'luma_inverted'] },
            },
            required: ['source', 'mode'],
            additionalProperties: false,
          },
          /** Multicam: which video track of the nested group renders. */
          multicam: {
            type: 'object',
            properties: { angle: { type: 'integer', minimum: 0 } },
            required: ['angle'],
            additionalProperties: false,
          },
          speed: positiveRationalTime,
          volume: { type: 'number', minimum: 0, maximum: 2 },
          /** Which streams this clip reads; absent = both (see types.ts). */
          streams: { enum: ['video', 'audio'] },
          /** Linked A/V group: clips sharing this id edit as one unit. */
          link: { type: 'string', pattern: '^lk_[A-Za-z0-9]+$' },
        },
        required: ['id', 'track', 'media', 'in', 'dur', 'start', 'fx', 'speed', 'volume'],
        additionalProperties: false,
      },
    },
    effects: {
      type: 'object',
      propertyNames: { pattern: '^fx_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^fx_[A-Za-z0-9]+$' },
          type: { type: 'string', minLength: 1 },
          params: {
            type: 'object',
            additionalProperties: { type: ['number', 'string', 'boolean'] },
          },
          /** Params driven by a control effect. See ParamLink in types.ts. */
          links: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                param: { type: 'string', minLength: 1 },
                effect: { type: 'string', pattern: '^fx_[A-Za-z0-9]+$' },
                source: { type: 'string', minLength: 1 },
                scale: { type: 'number' },
                offset: { type: 'number' },
              },
              required: ['param', 'effect'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'type', 'params'],
        additionalProperties: false,
      },
    },
    transitions: {
      type: 'object',
      propertyNames: { pattern: '^tr_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^tr_[A-Za-z0-9]+$' },
          track: { type: 'string', pattern: '^t_[A-Za-z0-9]+$' },
          fromClip: { type: 'string', pattern: '^c_[A-Za-z0-9]+$' },
          kind: {
            enum: [
              'crossfade',
              'dip_black',
              'dip_white',
              'wipe_left',
              'wipe_right',
              'wipe_up',
              'wipe_down',
              'slide_left',
              'slide_right',
              'slide_up',
              'slide_down',
              'smooth_left',
              'smooth_right',
              'circle_open',
              'circle_close',
              'radial',
              'pixelize',
              'zoom_in',
              'dissolve',
              'distance',
            ],
          },
          dur: positiveRationalTime,
        },
        required: ['id', 'track', 'fromClip', 'kind', 'dur'],
        additionalProperties: false,
      },
    },
    animations: {
      type: 'object',
      propertyNames: { pattern: '^anim_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^anim_[A-Za-z0-9]+$' },
          effect: { type: 'string', pattern: '^fx_[A-Za-z0-9]+$' },
          param: { type: 'string', minLength: 1 },
          keyframes: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                t: nonNegativeRationalTime,
                value: { type: 'number' },
                ease: { enum: ['hold', 'linear', 'ease_in', 'ease_out', 'ease_in_out', 'bezier'] },
                bezier: {
                  type: 'array',
                  minItems: 4,
                  maxItems: 4,
                  items: { type: 'number' },
                },
              },
              required: ['t', 'value', 'ease'],
              additionalProperties: false,
            },
          },
        },
        required: ['id', 'effect', 'param', 'keyframes'],
        additionalProperties: false,
      },
    },
    markers: {
      type: 'object',
      propertyNames: { pattern: '^mk_[A-Za-z0-9]+$' },
      additionalProperties: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^mk_[A-Za-z0-9]+$' },
          /** Sequence time, or CLIP-RELATIVE time when `clip` is present. */
          time: nonNegativeRationalTime,
          clip: { type: 'string', pattern: '^c_[A-Za-z0-9]+$' },
          /** Set exactly when `clip` is absent — the sequence this sits on. */
          sequence: { type: 'string', pattern: '^s_[A-Za-z0-9]+$' },
          name: { type: 'string' },
          color: { enum: ['white', 'cyan', 'green', 'yellow', 'orange', 'purple', 'blue'] },
          dur: positiveRationalTime,
          comment: { type: 'string' },
        },
        required: ['id', 'time', 'name', 'color'],
        additionalProperties: false,
      },
    },
  },
  required: ['version', 'id', 'name', 'sequences', 'activeSequence', 'media', 'clips', 'effects'],
  additionalProperties: false,
} as const;
