/**
 * Changes to a plain text as deltas, the form Yjs (and Quill) gives them: ops run over the text from
 * its start, each keeping (`retain`), putting in (`insert`) or taking out (`delete`) characters, and
 * what follows the last op is kept. Without Yjs, so that a field typed into can use them on the
 * app's first load.
 */
export type TextOp = { insert: string } | { delete: number } | { retain: number };
export type TextDelta = readonly TextOp[];

const lengthOf = (op: TextOp): number => ('insert' in op ? op.insert.length : 'delete' in op ? op.delete : op.retain);

/** Add an op, joined to the last when it is of the same kind; empty ones are left out. */
function push(out: TextOp[], op: TextOp): void {
  if (!lengthOf(op)) return;
  const last = out.at(-1);
  if (last && 'insert' in last && 'insert' in op) out[out.length - 1] = { insert: last.insert + op.insert };
  else if (last && 'delete' in last && 'delete' in op) out[out.length - 1] = { delete: last.delete + op.delete };
  else if (last && 'retain' in last && 'retain' in op) out[out.length - 1] = { retain: last.retain + op.retain };
  else out.push(op);
}

/** The ops of a delta, taken a part at a time; past the last, the rest of the text is kept. */
function reader(delta: TextDelta) {
  let i = 0;
  let used = 0;
  const op = (): TextOp | undefined => delta[i];
  return {
    more: (): boolean => i < delta.length,
    kind: (): 'insert' | 'delete' | 'retain' => {
      const o = op();
      return !o ? 'retain' : 'insert' in o ? 'insert' : 'delete' in o ? 'delete' : 'retain';
    },
    left: (): number => {
      const o = op();
      return o ? lengthOf(o) - used : Infinity;
    },
    /** Up to `n` characters of the op at hand (all that is left of it by default). */
    take(n = Infinity): TextOp {
      const o = op();
      if (!o) return { retain: n };
      const k = Math.min(n, lengthOf(o) - used);
      const part: TextOp = 'insert' in o ? { insert: o.insert.slice(used, used + k) } : 'delete' in o ? { delete: k } : { retain: k };
      used += k;
      if (used === lengthOf(o)) {
        i++;
        used = 0;
      }
      return part;
    },
  };
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * The change that turns `before` into `after`, one stretch replaced. `caret`: where the caret is in
 * `after`, which the characters put in end at: it tells where a character typed among others the
 * same went ("aa" to "aaa"). A character made of two halves (an emoji) is never cut in two.
 */
export function deltaBetween(before: string, after: string, caret: number): TextDelta {
  const most = Math.min(before.length, after.length);
  let end = 0;
  const endMost = Math.min(most, Math.max(0, after.length - caret));
  while (end < endMost && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  let start = 0;
  while (start < most - end && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  if (start > 0 && isHigh(before.charCodeAt(start - 1))) start--;
  if (end > 0 && isLow(before.charCodeAt(before.length - end))) end--;
  const out: TextOp[] = [];
  push(out, { retain: start });
  push(out, { delete: before.length - end - start });
  push(out, { insert: after.slice(start, after.length - end) });
  return out;
}

/** The change that turns `before` into `after`: what lies between their common start and, past it, their common end. */
export function changedPart(before: string, after: string): TextDelta {
  let same = 0;
  while (same < before.length && before[same] === after[same]) same++;
  return deltaBetween(before, after, same + Math.max(0, after.length - before.length));
}

const MOST_COMPARED = 1_000_000;

/** The lines two texts have in common, in order, as their places in each. */
function linesKept(a: readonly string[], b: readonly string[]): [number, number][] {
  const kept: [number, number][] = [];
  const rest = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let x = a.length - 1; x >= 0; x--) for (let y = b.length - 1; y >= 0; y--) rest[x][y] = a[x] === b[y] ? rest[x + 1][y + 1] + 1 : Math.max(rest[x + 1][y], rest[x][y + 1]);
  for (let x = 0, y = 0; x < a.length && y < b.length; ) {
    if (a[x] === b[y]) kept.push([x++, y++]);
    else if (rest[x + 1][y] >= rest[x][y + 1]) x++;
    else y++;
  }
  return kept;
}

/** The change that turns `before` into `after` line by line, or null where no line tells what became of what; `untouched`: how much of the end is known to be kept. */
function changedLines(before: string, after: string, untouched: number): TextDelta | null {
  const [a, b] = [before, after].map((text) => `${text}\n`.split(/(?<=\n)/));
  const most = Math.min(a.length, b.length);
  let start = 0;
  while (start < most && a[start] === b[start]) start++;
  let end = 0;
  while (end < most - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [gone, come] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  if (gone.length * come.length > MOST_COMPARED) return null;
  const kept = linesKept(gone, come);
  const below = a.slice(a.length - end).join('').length - 1;
  if (gone.length && come.length && !kept.length && gone.length !== come.length && untouched >= below) return null;

  const out: TextOp[] = [];
  let at = a.slice(0, start).join('').length;
  let read = 0;
  const replace = (old: string, now: string, whole: boolean): void => {
    let from = at;
    at += old.length;
    if (at > before.length) {
      if (!old || !now) from--;
      const own = (part: string): string => (old && now ? part.slice(0, -1) : part && `\n${part.slice(0, -1)}`);
      [old, now] = [own(old), own(now)];
    }
    const ops: TextDelta = whole ? [{ delete: old.length }, { insert: now }] : deltaBetween(old, now, 0);
    for (const op of [{ retain: from - read }, ...ops]) push(out, op);
    read = from + ops.reduce((n, op) => ('insert' in op ? n : n + lengthOf(op)), 0);
  };
  let [x, y] = [0, 0];
  for (const [nextX, nextY] of [...kept, [gone.length, come.length]]) {
    const [old, now] = [gone.slice(x, nextX), come.slice(y, nextY)];
    if (old.length === now.length) old.forEach((line, k) => replace(line, now[k], false));
    else replace(old.join(''), now.join(''), true);
    at += gone[nextX]?.length ?? 0;
    [x, y] = [nextX + 1, nextY + 1];
  }
  return out;
}

/**
 * The change typed into a field that turns `before` into `after`: one stretch replaced, as in
 * deltaBetween, or line by line where lines are put in place of others (a text pasted over a text).
 */
export function changeTyped(before: string, after: string, caret: number): TextDelta {
  const one = deltaBetween(before, after, caret);
  const start = one[0] && 'retain' in one[0] ? one[0].retain : 0;
  const gone = one.reduce((n, op) => ('delete' in op ? n + op.delete : n), 0);
  const come = one.reduce((text, op) => ('insert' in op ? text + op.insert : text), '');
  const lines = !!gone && !!come && `${before.slice(start, start + gone)}${come}`.includes('\n');
  return (lines && changedLines(before, after, before.length - start - gone)) || one;
}

/**
 * `delta` made to follow `first`, both made to the same text: the same change, made to the text
 * `first` turned it into. Where both put characters at one place, those of `first` stay before
 * when `firstBefore`. What `first` took out is not taken out again, and what it put in inside a
 * stretch `delta` takes out is kept: nobody's typing is lost to another's.
 */
export function rebase(first: TextDelta, delta: TextDelta, firstBefore: boolean): TextDelta {
  const a = reader(first);
  const b = reader(delta);
  const out: TextOp[] = [];
  while (a.more() || b.more()) {
    if (a.kind() === 'insert' && (firstBefore || b.kind() !== 'insert')) push(out, { retain: lengthOf(a.take()) });
    else if (b.kind() === 'insert') push(out, b.take());
    else {
      const n = Math.min(a.left(), b.left());
      const x = a.take(n);
      const y = b.take(n);
      if (!('delete' in x)) push(out, 'delete' in y ? y : { retain: n });
    }
  }
  if (out.length && 'retain' in out[out.length - 1]) out.pop();
  return out;
}

/**
 * Where a place in a text is once `delta` is made to it. `stays`: a place where `delta` puts
 * characters stays before them (a caret another's typing goes in front of); else it goes after.
 */
export function mapIndex(index: number, delta: TextDelta, stays: boolean): number {
  let at = index;
  let offset = 0;
  for (const op of delta) {
    if (offset > at) break;
    if ('delete' in op) {
      at -= Math.min(op.delete, at - offset);
      continue;
    }
    if ('insert' in op && (offset < at || !stays)) at += op.insert.length;
    offset += lengthOf(op);
  }
  return at;
}
