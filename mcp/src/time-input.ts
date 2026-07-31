/**
 * Every time-shaped MCP parameter accepts EITHER an exact rational {num, den}
 * (the document's native form) OR a plain seconds number, converted at
 * millisecond precision. The document itself only ever stores rationals;
 * floats exist solely at the tool boundary.
 */

import { z } from 'zod';
import { fromSeconds, rt, type RationalTime } from '@sangam/formats';

export const timeInput = z.union([
  z.number().finite(),
  z.strictObject({ num: z.number().int(), den: z.number().int().positive() }),
]);

export type TimeInput = z.infer<typeof timeInput>;

export function toRational(t: TimeInput): RationalTime {
  return typeof t === 'number' ? fromSeconds(t) : rt(t.num, t.den);
}
