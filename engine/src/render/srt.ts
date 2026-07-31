/**
 * SRT sidecar export for caption tracks. Items group by their line index; a
 * cue's text is the words of the line joined with spaces.
 */

import type { CaptionTrack } from '@sangam/formats';
import { groupCaptionLines } from './ass.js';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Seconds to an SRT HH:MM:SS,mmm timestamp. */
function srtTime(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, '0')}`;
}

export function generateSrt(track: CaptionTrack): string {
  const blocks = groupCaptionLines(track).map((line, index) => {
    const text = line.items
      .map((item) => item.text.replace(/\s+/g, ' ').trim())
      .filter((t) => t.length > 0)
      .join(' ');
    return `${index + 1}\n${srtTime(line.startSeconds)} --> ${srtTime(line.endSeconds)}\n${text}`;
  });
  return blocks.join('\n\n') + '\n';
}
