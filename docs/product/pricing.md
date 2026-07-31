# Pricing and tiers — the implementation spec

Doc 05 §5 sets the commercial position. This turns it into decisions an
engineer can act on: exactly what each tier unlocks, where the check happens
in the code, and the lines we will not cross to make a sale.

Nothing here is enforced yet. That is deliberate — gates are the last thing
to land, because a gate written before the feature it guards is a guess. This
file is the contract those gates will be written against.

## The position

Two sentences, because everything below follows from them:

1. **The editor is the acquisition engine.** Free is not a demo. It cuts,
   colours, captions and exports real work at 1080p with no watermark.
2. **We sell the AI, not the software.** Compute costs money; a timeline does
   not. That is why a perpetual licence is honest here in a way it is not for
   a company whose whole product is a monthly model bill.

## Tiers

| | Free | Creator | Studio |
|---|---|---|---|
| Price | ₹0 | ₹499–799/mo · $12–15/mo (annual ≈ 40% off) | ₹14,999 · $199–249 **one-time** |
| Editor, timeline, colour, keying, motion | full | full | full |
| Export | 1080p, no watermark | up to 4K | up to 4K |
| Caption styles | 2 | all 8 + trend packs | all 8 + trend packs |
| Local AI jobs | 3/day | unlimited | unlimited |
| Viral clips, enhancement | preview only | yes | yes |
| MCP server | **free forever** | free | free |
| Updates | rolling | while subscribed | this major version + 12 months |

Studio is the flag we plant loudly. Resolve proved $295 one-time wins hearts;
Topaz killing perpetual licences in late 2025 left that ground empty.

## Rules we do not break

- **No watermarks on the free tier.** A watermark makes free users into
  advertisers for the thing they resent. 1080p is the honest limit.
- **No opaque credits.** Cloud compute is priced per minute of video, and the
  estimate is shown *before* the job runs — the same honest-estimate machinery
  the AI Tools panel already uses for local jobs. Credit math is the single
  most-complained-about pattern across every competitor.
- **BYO API keys always work, at zero markup.** If someone brings their own
  Anthropic or ASR key, we take nothing. The Claude panel already works this
  way.
- **The MCP server is free forever, in every tier.** Developers are a
  distribution channel, not a revenue line.
- **A lapsed subscription never takes away work.** Projects, exports already
  made, and the editor itself keep working; only the paid features stop.
- **Nothing phones home to render.** Local-first is a product promise, not a
  pricing lever.

## Where the checks go

One rule, matching the architecture rule: **entitlement is checked at the
command API, never in a panel.** A gate implemented in React is a gate that
Claude and the MCP server walk straight past — and the whole point of this
codebase is that the UI and the agent share one path.

Concretely, when gating lands:

| Gate | Enforced in | Shape |
|---|---|---|
| Export resolution | `start_export` handler | reject with a specific code before the job queues |
| Caption styles | `add_captions` / `set_caption_style` | reject unknown-for-tier style by name |
| AI job quota | `run_ai_job` handler | counted per local day, in the project-independent prefs store |
| Cloud compute | the cloud backend call | estimate first, charge after, receipt in the job result |

Every rejection carries a machine-readable code and a sentence a human can
act on, exactly like every other error in the command API. A gate that says
"upgrade" without saying what it blocked is a bug.

## What has to exist before any of this ships

- A licence check that works offline for at least 30 days. An editor that
  stops working on a plane is not a professional tool.
- A "what does my tier include" surface in Settings that is readable without
  a network call.
- Cloud compute metering that a user can audit — per job, in minutes, with
  the estimate and the actual side by side.

Until those three exist, shipping tiers would make the product worse. The
order is: features first, honest metering second, gates last.
