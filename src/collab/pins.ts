import * as Y from 'yjs';
import { pinHere, placePins, samePin } from '../model/comments';
import { parseSequence, seqFollow, seqSig } from '../model/sequence';
import type { CommentPin, Doc, Node, SequenceNode, StickyNode } from '../model/types';
import type { BoardEdit } from './edits';
import { type Check, type YMap, isNumber, isString, readInOrder } from './entries';
import { nodeOf } from './nodes';

interface Span {
  from: unknown;
  to: unknown;
}
interface HeldPin extends Span, Pick<CommentPin, 'seq' | 'item' | 'sig' | 'dx' | 'dy'> {
  x: number;
  y: number;
}

const isWhole = (v: unknown): v is number => Number.isSafeInteger(v);
const isCount = (v: unknown): v is number => isWhole(v) && v >= 0;

const HELD: Record<Exclude<keyof HeldPin, keyof Span>, Check> = { seq: isString, item: isWhole, sig: isString, dx: isNumber, dy: isNumber, x: isNumber, y: isNumber };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function pinOf(node: YMap): HeldPin | null {
  const on = node.get('on') as Record<string, unknown> | null | undefined;
  const pos = node.get('pos') as { x: number; y: number } | undefined;
  if (!on || typeof on !== 'object' || Object.entries(HELD).some(([key, check]) => !check(on[key]))) return null;
  return on.x === pos?.x && on.y === pos?.y ? (on as unknown as HeldPin) : null;
}

function spanOf(node: YMap, pin: HeldPin): Span {
  const again = node.get('again') as (Span & { of: unknown }) | undefined;
  return again && same(again.of, pin.from) ? again : pin;
}

function sourceOf(nodes: YMap, seq: string): Y.Text | null {
  const node = nodes.get(seq);
  const text = node instanceof Y.Map && node.get('type') === 'sequence' ? node.get('text') : null;
  return text instanceof Y.Text ? text : null;
}

function whereIs(source: Y.Text, { from, to }: Span, undone = false): [number, number] | null {
  const at = [from, to].map((end) => {
    const id = (end as { item?: { client?: unknown; clock?: unknown } } | null)?.item;
    if (!isCount(id?.client) || !isCount(id?.clock)) return null;
    const found = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(end), source.doc!, undone);
    return found?.type === source ? found.index : null;
  });
  return at[0] === null || at[1] === null ? null : [at[0], at[1]];
}

function itemOf(source: Y.Text, pin: HeldPin, span: Span): { item: number; lost: boolean } {
  const d = parseSequence(source.toString());
  const at = whereIs(source, span);
  if (at && at[1] > at[0]) {
    const item = d.spans.findIndex(([from, to]) => from < at[1] && to > at[0]);
    if (item >= 0) return { item, lost: false };
  }
  const row = at ? d.spans.filter(([from]) => from < at[0]).length : pin.item;
  const near = at ? row - 0.5 : row;
  const alike = d.items.flatMap((it, i) => (seqSig(d, it) === pin.sig ? [i] : []));
  if (!alike.length) return { item: row, lost: true };
  return { item: alike.reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a)), lost: false };
}

function pinFor(nodes: YMap, node: YMap): CommentPin | undefined {
  const pin = pinOf(node);
  if (!pin) return undefined;
  const { seq, dx, dy } = pin;
  const source = sourceOf(nodes, seq);
  const { item, lost } = source && pin.item >= 0 ? itemOf(source, pin, spanOf(node, pin)) : { item: pin.item, lost: true };
  if (lost) return { seq, item, sig: pin.sig, dx, dy, lost };
  const d = parseSequence(source!.toString());
  return { seq, item, sig: seqSig(d, d.items[item]), dx, dy };
}

const entryOf = (nodes: YMap, id: string): YMap | null => {
  const node = nodes.get(id);
  return node instanceof Y.Map ? (node as YMap) : null;
};

export function readPinned(nodes: YMap): Node[] {
  const read = readInOrder(nodes, nodeOf).map((n) => {
    const on = n.type === 'sticky' ? pinFor(nodes, entryOf(nodes, n.id)!) : undefined;
    return on ? { ...n, on } : n;
  });
  return placePins({ nodes: read }).nodes;
}

const spanAt = (source: Y.Text, [from, to]: readonly [number, number]): Span => ({
  from: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(source, from)),
  to: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(source, to, -1)),
});

function writePin(nodes: YMap, node: YMap, on: CommentPin | undefined): void {
  if (!on) {
    if (node.get('on')) node.set('on', null);
    return;
  }
  const { seq, sig, dx, dy } = on;
  const source = sourceOf(nodes, seq);
  const item = on.lost ? -1 : on.item;
  const span = source ? parseSequence(source.toString()).spans[item] : undefined;
  const { x, y } = node.get('pos') as { x: number; y: number };
  node.set('on', { seq, ...(source && span ? spanAt(source, span) : { from: null, to: null }), item, sig, dx, dy, x, y });
}

const isSticky = (n: Node): n is StickyNode => n.type === 'sticky';

export function pinMoved(nodes: YMap, edit: BoardEdit): void {
  const ids = [...edit.add.map((x) => x.node.id), ...[...edit.set].flatMap(([id, change]) => ('x' in change ? [id] : []))];
  const comments = ids.filter((id) => entryOf(nodes, id)?.get('type') === 'sticky');
  if (!comments.length) return;
  const drawn = readInOrder(nodes, nodeOf);
  for (const n of drawn.filter(isSticky)) if (comments.includes(n.id)) writePin(nodes, entryOf(nodes, n.id)!, pinHere({ nodes: drawn }, n));
}

export function leaveInPlace(nodes: YMap, edit: BoardEdit): void {
  const gone = new Set([...edit.remove].filter((id) => sourceOf(nodes, id)));
  if (!gone.size) return;
  for (const n of readPinned(nodes).filter(isSticky)) {
    if (!n.on || !gone.has(n.on.seq) || edit.remove.has(n.id)) continue;
    const node = entryOf(nodes, n.id)!;
    const pin = pinOf(node)!;
    if (pin.x === n.x && pin.y === n.y) continue;
    node.set('pos', { x: n.x, y: n.y });
    node.set('on', { ...pin, x: n.x, y: n.y });
  }
}

export function putPins(nodes: YMap, wanted: readonly Node[]): void {
  const now = new Map(readPinned(nodes).map((n) => [n.id, n]));
  for (const n of wanted.filter(isSticky)) {
    const is = now.get(n.id);
    const node = entryOf(nodes, n.id);
    if (is?.type !== 'sticky' || !node || (is.x === n.x && is.y === n.y && samePin(is.on, n.on) && is.on?.item === n.on?.item && !is.on?.lost === !n.on?.lost)) continue;
    node.set('pos', { x: n.x, y: n.y });
    writePin(nodes, node, n.on);
  }
}

const MOST_COMPARED = 10_000_000;

export function followRewritten(nodes: YMap, before: Doc): void {
  const was = new Map(before.nodes.map((n) => [n.id, n]));
  let compared = 0;
  const now = readPinned(nodes);
  const diagrams = new Map(now.filter((n): n is SequenceNode => n.type === 'sequence').map((n) => [n.id, n.text]));
  for (const n of now.filter(isSticky)) {
    const then = was.get(n.id);
    const source = then?.type === 'sticky' && then.on && !then.on.lost && samePin(then.on, n.on) ? was.get(then.on.seq) : undefined;
    const text = source && diagrams.get(source.id);
    if (text === undefined || source?.type !== 'sequence') continue;
    const cost = parseSequence(source.text).items.length * parseSequence(text).items.length;
    if (compared + cost > MOST_COMPARED) continue;
    compared += cost;
    const item = seqFollow(source.text, text, (then as StickyNode).on!.item);
    if (item < 0 || (item === n.on!.item && !n.on!.lost)) continue;
    const d = parseSequence(text);
    writePin(nodes, entryOf(nodes, n.id)!, { ...n.on!, item, sig: seqSig(d, d.items[item]), lost: undefined });
  }
}

export function markPutBack(nodes: YMap): void {
  nodes.forEach((node) => {
    const pin = node instanceof Y.Map && node.get('type') === 'sticky' ? pinOf(node as YMap) : null;
    const source = pin && sourceOf(nodes, pin.seq);
    if (!pin || !source || pin.item < 0) return;
    const span = spanOf(node as YMap, pin);
    const at = whereIs(source, span);
    if (at && at[1] > at[0]) return;
    const back = [span, pin].map((s) => whereIs(source, s, true)).find((x) => x && x[1] > x[0]);
    if (back) (node as YMap).set('again', { of: pin.from, ...spanAt(source, back) });
  });
}
