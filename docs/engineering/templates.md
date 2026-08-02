# `.sgt` — the template format

Doc 01 §6: *"Template format (.sgt) — our .mogrt-equivalent: lock a design,
expose text/colors/media slots; the seed of a community marketplace."*

Format: `formats/src/template.ts` (types, `SGT_SCHEMA_V1`, `validateTemplate`,
`parseTemplate`/`serializeTemplate`). Operations: `engine/src/template.ts`
(`createTemplate`) and the `instantiate_template` edit op. Tests:
`formats/test/template.test.ts`, `engine/test/template.test.ts`, and the
rendered proof in `goldens/cases/06-template.mjs`.

## What a template is

A **fragment of a document** — some clips, their effects, their animations, the
transitions between them — with declared **slots**: named holes an instantiator
fills. It is not a project, not a preset and not a bundle.

It obeys the `.sangam` non-negotiables (Doc 02 §4) without exception: stable
immutable ids, rational time only, flat entity maps keyed by id, versioned,
JSON-Schema validated with machine-readable `ValidationIssue`s. One rule is
specific to templates:

> **A template carries no media files.** Every clip in it is either a
> source-less virtual layer (`text`, `shape`, `adjustment` — the design itself)
> or a **media slot** the instantiator fills from their own bin.

That is what makes a `.sgt` a ~10 kB design worth sharing rather than a project
archive, and it is enforced: `template.media_slot_default` rejects a media slot
that ships a path, and `createTemplate`'s tests assert the source file names do
not appear anywhere in the output.

## Shape

```jsonc
{
  "version": 1,
  "kind": "sangam.template",          // tells a loader a .sgt from a .sangam
  "id": "sgt_7Kd2pQxaWm",
  "name": "Podcast lower third",
  "design": { "width": 1920, "height": 1080, "fps": {"num":30,"den":1} },
  "dur": { "num": 10, "den": 1 },     // end of the last clip
  "tracks":  [ { "id": "tt_…", "kind": "video", "name": "V1", "clips": ["tc_…"] } ],
  "clips":   { "tc_…": { "track": "tt_…", "source": …, "start": …, "fx": ["tfx_…"], … } },
  "effects": { "tfx_…": { "type": "shape.basic", "params": { … } } },
  "animations": { "tan_…": { "effect": "tfx_…", "param": "opacity", "keyframes": […] } },
  "transitions": { "ttr_…": { "track": "tt_…", "fromClip": "tc_…", "kind": "crossfade", "dur": … } },
  "slots": [ … ]
}
```

`source` is a discriminated union, validated by the schema as a `oneOf`:

```jsonc
{ "virtual": "text" }        // the template owns this layer outright
{ "slot": "sl_footage" }     // the instantiator supplies the media
```

**Times.** Clip `start` is *template-relative*: `createTemplate` rebases so the
earliest clip in the design sits at 0, and instantiation adds the requested
offset. Keyframe times stay *clip-relative*, exactly as in a document, so a
template's motion is correct wherever it lands and survives a later ripple.

**Ids live in a separate namespace** — `tt_` track, `tc_` clip, `tfx_` effect,
`tan_` animation, `ttr_` transition, `sl_` slot, `sgt_` template. Deliberately
different prefixes from the document's `t_`/`c_`/`fx_`/`anim_`/`tr_`, so a
template id leaking into a document is a *schema violation* rather than a
subtle cross-instance link nobody notices. A test asserts none of the six
prefixes appears in a document after instantiation.

## Slots

```ts
{ id, key, label, kind: 'text'|'color'|'number'|'media'|'boolean', default?, targets?, clips?, mediaKinds? }
```

- **`key`** is the stable machine name a caller supplies a value for
  (`^[a-z0-9][a-z0-9_]*$`). Not the id (an internal handle) and not the label
  (display copy that may be translated) — the key is what a saved preset, an
  MCP call or a marketplace listing refers to.
- **`targets`** (text / colour / number) are `{effect, param}` pairs. One slot
  can write to many params, which is the point of the colour slots below.
- **`clips`** (media) are the template clips this slot supplies the source for.
- **`default`** is the design's own copy or accent colour — what a template
  ships so it can be dropped in and looked at before anything is typed. Media
  slots may not have one.
- **`boolean`** slots carry the strings `"on"` and `"off"` (a slot value is a
  string or a number, and an effect param that switches something is a
  `choice`). They exist so a panel can draw a CHECKBOX rather than a text
  field, and `"yes"` is refused at instantiation rather than written and read
  as off.

`validateTemplate` checks that every target names a param the effect actually
carries (`template.missing_param`), that no slot writes nowhere
(`template.empty_slot`), that keys are unique (`template.duplicate_slot_key`),
and that a clip filled by a slot is filled by a *media* slot which lists it
back (`template.slot_kind_mismatch`, `template.slot_clip_unlisted`).

## Operation 1 — `createTemplate(doc, { clips, name, … })`

Pure. Takes a **selection of document clips** and returns
`{ template, warnings }`, throwing `TemplateError` (carrying issues) on
anything it refuses.

- Times rebase to 0; lanes are the tracks the selection touches, in document
  order, renamed V1…/A1….
- Effects and the animations driving them are deep-copied and remapped to
  `tfx_`/`tan_` ids.
- A transition travels only if **both** sides of its cut are in the selection —
  half a dissolve is a dangling reference, not a design. Dropping one is a
  warning, not an error.
- **Media slots** are grouped by *media item*, not by clip: a two-shot template
  asks for two files, not four. The key is a slug of the file's basename.
- **Text slots** (`textSlots`, default on): one per `text.basic` layer,
  defaulting to the design's own copy, keyed by a slug of that copy.
- **Colour slots** (`colorSlots`, default on): grouped **by value** across
  `text.basic.color/borderColor`, `text.animator.fillColor`,
  `shape.basic.fillColor/strokeColor` and `key.ultra.keyColor`. A design using
  one accent on a card and a title yields **one** slot with two targets, so
  re-branding is one value rather than one per layer. This is the behaviour a
  marketplace template needs and it falls out of the data.
- **Control slots** (`controlSlots`, default on): every `control.*` effect in
  the design becomes a slot — `control.number` a number, `control.color` a
  colour, `control.checkbox` a boolean, `control.point` two numbers (`_x`,
  `_y`). Keyed by a slug of the control's `label`, labelled with it. This is
  what makes a template PARAMETRIC: the slot writes the CONTROL, never the
  params it drives, so a design with one knob and eight links asks for one
  number and the eight follow at render time.
- **The rig travels**, remapped in a second pass (a link may point at a control
  on another clip in the same selection, whose template id did not exist on the
  first). A link whose control was left OUT of the selection is dropped and
  named in the warnings; the driven param keeps its own stored value, so the
  design still renders. `validateTemplate` refuses a hand-edited `.sgt` whose
  link names a non-control (`template.link_not_a_control`) or hangs one off a
  control (`template.link_control_target`). Full account of the rig itself in
  `animation.md`.

The result is validated before it is returned, so `createTemplate` can never
hand back a `.sgt` that `instantiate_template` would reject.

## Operation 2 — the `instantiate_template` op

```ts
{ op: 'instantiate_template', template, at, values?, tracks? }
```

`values` is `slot key → string | number | MediaId`. `tracks` maps template lane
ids onto **existing** document tracks; unmapped lanes get a new track each,
which is the safe default (a lower third dropped onto a busy V1 would otherwise
be an overlap error).

### Why it is ONE op and not a batch

An op batch cannot reference an id a previous op in the same batch minted —
the same constraint `planCutRemoval` works around in the desktop app. A
template's animations must name **its own instance's** effects, so
`add_effect` + `set_animation` as separate ops could not express it. One op
also means one undo entry and one validation pass for what the user experienced
as one action, exactly like `add_kinetic_captions`.

### The id remapping

This is the interesting part: *a template instantiated twice must not collide
with itself.*

1. Resolve every slot value first (supplied, else default), and fail before
   writing anything if one is missing or the wrong kind.
2. Mint the maps — one fresh document id per template track, clip, effect,
   animation and transition — **before** anything is written.
3. Write entities, rewriting *every* reference through those maps: a track's
   clip list, a clip's `track` and `fx`, an animation's `effect`, a
   transition's `track` and `fromClip`. Nothing is ever copied verbatim.

The decisive test is not "the ids differ". It is: instantiate twice, then for
every animation in the result, find the clip carrying its effect and assert
that animation and clip belong to the **same instantiation**. A stale map
passes an id-uniqueness check and fails that one.

### Errors it returns (all machine-readable)

| code | when |
|---|---|
| `template.missing_slot_value` | a slot has neither a supplied value nor a default |
| `template.unknown_slot` | `values` names a key the template does not have (the message lists the real keys) |
| `template.bad_slot_value` | wrong JSON type for the slot kind |
| `template.missing_media` / `template.bad_media_kind` | the media id is not in this project, or is the wrong kind |
| `template.track_kind_mismatch` | a mapped track is the wrong kind, or a virtual layer was aimed at an audio track |
| `template.overlap` | the design would land on top of an existing clip (the message names both ways out: move the playhead, or map the lane elsewhere) |
| `track.locked` | a mapped target track is locked |
| `template.media_too_short` | the supplied media cannot fill the clip at all |
| `template.schema` + the rest | the template itself is invalid; the format validator's issues are returned verbatim |

### Warnings it returns (honest, not fatal)

- **Supplied media shorter than the design assumed** → the clip is clamped and
  counted, rather than failing the whole instantiation over 200 ms.
- **Sequence size differs from `design`** → *"pixel positions and font sizes are
  absolute and are NOT rescaled"*. A 1080×1920 template dropped into a
  1920×1080 sequence keeps its numbers; auto-rescaling text and geometry is a
  bigger decision than an instantiation should make silently.

## The golden

`goldens/cases/06-template.mjs` instantiates a hand-authored template — the
shape a downloaded marketplace file has — into a project that has never seen
it, with all three slot kinds filled: media (the project's own footage), text
(replacing the placeholder copy) and colour (re-branding the card). The
recorded frame at 2.0 s catches what no structural test can: a crop that did
not travel, a colour written into the wrong param, an animation still pointing
at the design's own effect id. The card's opacity animation is exactly half way
through its 2 s fade at that frame, so the animation being instantiated is
visible in the picture.

## Wired

The store — where templates live and how a caller names one — is
`mcp/src/templates.ts`.

### The wire shape, and why it is a REFERENCE

```jsonc
{ "op": "instantiate_template", "template": "podcast-lower-third",
  "at": 2.5, "values": { "headline": "Kya scene hai" } }
```

`template` is a **union**: a reference string — a file name (with or without
`.sgt`), the template's id, or its name, matched case-insensitively — or an
inline `.sgt` object for a caller that already has one (the UI that just built
it, a test fixture, an agent carrying a design it generated). One "which
template" question, one field.

The reference is what makes the op usable by an agent at all. A modest lower
third is ~10 kB of JSON; pasting it into `apply_edits` would mean reading a
file the agent has no tool for, spending thousands of tokens echoing it back,
and risking one character of drift in a JSON-Schema-validated document.

**The HOST resolves it.** `resolveOps` is the pre-pass every `apply_edits`
entry point runs — the desktop host, the standalone MCP server, and the
standalone `run_script` map — turning wire ops into engine ops and loading the
named `.sgt` out of `<project>/templates/` on the way. It is the single place
that knows an op can need the filesystem; `toEditOp` stays pure and throws
loudly if it is ever handed an unresolved reference, because that would be a
wiring bug rather than a user error. In live mode the app is the host, so
Claude Desktop resolves against the user's own templates directory.

**A bad reference is the discovery path**: `template.unknown_ref` lists every
template that IS there, with name, file name and id. That is why
`list_templates` does not have to be an MCP tool.

### Commands

| Command | Who | What |
|---|---|---|
| `create_template { clips, name, description?, textSlots?, colorSlots? }` | UI only | `createTemplate` + write a `.sgt`. Returns id/name/fileName/path/slots/warnings. |
| `list_templates` | UI only | Every valid `.sgt` with its slots (key, label, kind, default, mediaKinds, `required`, `targetCount`) — enough to build a fill-in form. Unreadable files come back in `invalid[]` named with the reason, never hidden. |
| `apply_edits` op `instantiate_template` | UI **and** both MCP modes | One op, one undo entry (see above). |

`create_template` and `list_templates` are **UI-only host commands**, the
`get_waveform` / `get_media_thumbnail` precedent, and the choice is deliberate:
the MCP surface is at 38 tools against Doc 02's ~40–60 degradation line, and
authoring a template is a design act performed on a selection a human made. An
agent that wants a template asks the user to save one. Instantiating — the half
that is genuinely agent work — rides `apply_edits`.

Saving **uniquifies** (`podcast-lower-third.sgt`,
`podcast-lower-third-2.sgt`, …) rather than overwriting: a template is
somebody's design.

### UI: the Motion workspace, under the Layers bar

`apps/desktop/src/ui/panels/TemplatesPanel.tsx`, rendered by
`MotionWorkspace` directly beneath the "Text layer / Shape layer" buttons.

A template is a **design**, not an asset — the format rule is that it carries
no media files at all, `createTemplate` derives its text slots from
`text.basic` layers and its colour slots from text/shape/key colours, and
instantiating one drops layers, effects and keyframe curves onto new tracks.
That is exactly what the Layers bar above it does for a single layer; a
template is the multi-layer version of that button.

The Media workspace was the alternative and is the wrong room: its whole
vocabulary is footage — poster frames, durations, resolutions, proxies, usage
counts — and a template has none of those properties by construction.

The panel builds its fill-in form from `list_templates`' slot list (text and
number inputs, a bin picker filtered by `mediaKinds` for media slots),
pre-fills the design's own defaults, refuses to instantiate until every
`required` slot has a value, and states a `design` size mismatch rather than
silently rescaling. Saving takes a name plus a checkbox list of timeline clips,
seeded from the current selection — a design is usually more than the one clip
the timeline selection happens to hold.
