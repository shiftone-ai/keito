import * as Y from 'yjs';
import type { TextAt } from '../model/target';
import type { Edge, EdgeEnd, Pt } from '../model/types';
import type { Change, Items } from './edits';
import { type Check, type TextPlace, type YMap, isBoolean, isNumber, isString, oneOf, readInOrder, setEach, textOf, writeItems } from './entries';
import { LINE_ATTRIBUTES, LINE_TEXTS, type LineAttribute } from './scope';

/**
 * The lines of a shared board as the project holds them (see model.ts for the rest of the project):
 *
 * line: Y.Map { id, order, ends: { from, to }, label: Y.Text, note: Y.Text, …its attributes, …its places in lists }
 *
 * The two ends are one value: two people pulling the ends of one line at once end with the ends one
 * of them gave it, never a line neither drew. Each attribute is a key of its own (see LINE_ATTRIBUTES
 * in scope.ts), so one person's rewiring and another's change to the cable are both kept. What the
 * drawing leaves out (a line whose node or port is gone) is valid.ts's; its places in the lists put
 * in order by hand, listOrder.ts's.
 */

const isPoint: Check = (v) => !!v && typeof v === 'object' && isNumber((v as Pt).x) && isNumber((v as Pt).y);

/** What a value written under each attribute must be to be read back: anything else is left unread. */
const CHECKS = {
  signal: isString,
  length: (v) => v === null || isNumber(v),
  arrow: oneOf(['none', 'end', 'both']),
  dash: isBoolean,
  cableId: isString,
  showId: isBoolean,
  showLength: isBoolean,
  stacked: isBoolean,
  showProtocol: isBoolean,
  spec: isString,
  maker: isString,
  model: isString,
  url: isString,
  color: isString,
  fontSize: isNumber,
  labelAt: isNumber,
  route: (v) => Array.isArray(v) && v.every(isPoint),
  tidied: isBoolean,
  tag: isBoolean,
} satisfies Record<LineAttribute, Check>;

/** Whether a line can hold `v` under `key`. */
export const isLineValue = (key: LineAttribute, v: unknown): boolean => CHECKS[key](v);

/** What every line holds (see makeEdge): one without them is not whole. */
const REQUIRED: readonly LineAttribute[] = ['signal', 'length', 'arrow'];

const SIDES = oneOf(['left', 'right', 'top', 'bottom']);

/** An end of a line holding only what an end holds; null for what is not one. */
export function endOf(v: unknown): EdgeEnd | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!isString(o.node)) return null;
  const end: EdgeEnd = { node: o.node as string };
  if (isString(o.port)) end.port = o.port as string;
  if (SIDES(o.side)) end.side = o.side as EdgeEnd['side'];
  if (isNumber(o.at)) end.at = o.at as number;
  return end;
}

/** A line as the drawing reads it; null for one not whole. */
function lineOf(id: string, line: YMap): Edge | null {
  const ends = line.get('ends') as Record<string, unknown> | undefined;
  const from = endOf(ends?.from);
  const to = endOf(ends?.to);
  if (!from || !to) return null;
  const out: Record<string, unknown> = { id, from, to, label: textOf(line.get('label')), note: textOf(line.get('note')) };
  for (const key of LINE_ATTRIBUTES) {
    const v = line.get(key);
    if (CHECKS[key](v)) out[key] = v;
  }
  return REQUIRED.every((key) => key in out) ? (out as unknown as Edge) : null;
}

const isLineText = oneOf(LINE_TEXTS);

/** Where a line holds a text typed by hand (see TextAt): its label or its note; null for any other. */
export const lineTextPlace = (line: YMap, at: TextAt): TextPlace | null => (isLineText(at.field) ? { holder: line, key: at.field } : null);

/** A board's lines as the project holds them (those not whole left out), in the order they were put there. */
export const readLines = (lines: YMap): Edge[] => readInOrder(lines, lineOf);

function putLine(lines: YMap, e: Edge, order: number): void {
  const line = new Y.Map<unknown>();
  lines.set(e.id, line);
  line.set('id', e.id);
  line.set('order', order);
  line.set('ends', { from: e.from, to: e.to });
  line.set('label', new Y.Text(e.label));
  line.set('note', new Y.Text(e.note));
  for (const key of LINE_ATTRIBUTES) if (e[key] !== undefined) line.set(key, e[key]);
}

const ENDS = new Set(['from', 'to']);

/** Change attributes of a line in place, each on its own; its ends, both at once. */
function changeLine(line: YMap, change: Change): void {
  if ('from' in change) line.set('ends', { from: change.from, to: change.to });
  setEach(line, change, ENDS);
}

/** Put lines on a board, change and take off lines of it (see writeItems). */
export const writeLines = (lines: YMap, edit: Items<Edge>): void => writeItems(lines, edit, changeLine, putLine);
