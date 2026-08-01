/**
 * How `export_otio` reports itself to an agent.
 *
 * The FILE is only half the deliverable. An OTIO export is a handoff — the
 * editor on the other end opens it in Resolve or Premiere and finishes the
 * job — and everything in `dropped[]` is something they will not see and must
 * be told about. So the tool result carries the drop list verbatim (machine
 * readable, for a caller that wants to act on it) AND as sentences, so the
 * agent relaying this to a human has the words ready.
 *
 * Shared by both MCP modes so the standalone server and the live proxy say the
 * same thing about the same file.
 */

export interface OtioDropLike {
  kind: string;
  count: number;
  detail: string;
}

export interface OtioCommandResult {
  path?: unknown;
  fileName?: unknown;
  durationSeconds?: unknown;
  warnings?: unknown;
  dropped?: unknown;
  roundTrip?: unknown;
}

function asDrops(value: unknown): OtioDropLike[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (d): d is OtioDropLike =>
      typeof d === 'object' && d !== null && typeof (d as OtioDropLike).kind === 'string',
  );
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Human-readable summary followed by the raw payload. The raw payload is last
 * and complete: nothing about what was lost is paraphrased away.
 */
export function formatOtioResult(payload: OtioCommandResult): string {
  const drops = asDrops(payload.dropped);
  const warnings = asStrings(payload.warnings);
  const lines: string[] = [];
  lines.push(`Wrote ${String(payload.path)} (OpenTimelineIO, ${String(payload.durationSeconds)}s).`);
  lines.push(
    'EXPORT ONLY — this is not a round trip: re-importing the .otio would not rebuild this project.',
  );
  if (drops.length === 0) {
    lines.push('Nothing was dropped: every clip, gap, transition and marker crossed into OTIO.');
  } else {
    lines.push(
      `DROPPED — ${drops.length} class(es) of thing OTIO cannot hold. Tell whoever receives the file:`,
    );
    for (const d of drops) {
      lines.push(`  • ${d.kind} (${d.count}): ${d.detail}`);
    }
  }
  if (warnings.length > 0) {
    lines.push('Notes:');
    for (const w of warnings) lines.push(`  • ${w}`);
  }
  lines.push(JSON.stringify(payload));
  return lines.join('\n');
}
