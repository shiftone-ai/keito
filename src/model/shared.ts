import { sameBoard } from './history';
import { fitLegends } from './legend';
import type { DeviceNode, Doc, Node } from './types';

/**
 * Things shared between the boards of a project. The PC on one system board, the same PC on another
 * (the backyard's, the venue's) and the PC a piece of software runs on are one thing: devices
 * carrying the same `shared` key. Their particulars (name, maker, model …) are kept alike — the newest wins, by
 * `sharedAt` — when one is edited (written through to the other boards) and when a board is
 * opened (taking in what changed elsewhere meanwhile, say by the command line).
 *
 * A piece of software names the device it runs on (`runsOn`) and takes its host name and address.
 */

export type ShareNode = DeviceNode;
/** Only devices are shared (gear and software alike). */
export const canShare = (n: Node): n is ShareNode => n.type === 'device';

/** Particulars kept alike between devices. */
export const DEVICE_FIELDS = ['text', 'maker', 'model', 'category', 'ip', 'host', 'url'] as const;

/** The particulars of a node that sharing keeps alike, as a comparable string. */
export function signature(n: ShareNode): string {
  return JSON.stringify(DEVICE_FIELDS.map((k) => n[k] ?? ''));
}

/** `target` with the particulars of `source`. */
export function takeFrom(target: ShareNode, source: ShareNode): ShareNode {
  const next = { ...target };
  for (const k of DEVICE_FIELDS) (next as unknown as Record<string, unknown>)[k] = k === 'text' || k === 'maker' || k === 'model' || k === 'category' ? (source[k] ?? '') : source[k];
  return { ...next, sharedAt: source.sharedAt };
}

/** One shareable node of a board of the project, as the catalog lists it. */
export interface Entry {
  board: string;
  boardTitle: string;
  kind: Doc['kind'];
  node: ShareNode;
}

/** Every shareable node with a name on the given boards (the project's), the open board included. */
export function catalog(boards: Doc[]): Entry[] {
  return boards.flatMap((d) => d.nodes.filter(canShare).filter((n) => n.text.trim()).map((node) => ({ board: d.id, boardTitle: d.meta.title, kind: d.kind, node })));
}

type Copy = Pick<Entry, 'board' | 'kind' | 'node'>;

const onSystemBoard = ({ kind }: Copy): boolean => (kind ?? 'system') === 'system';
const undatedOnSystem = (c: Copy): boolean => !c.node.sharedAt && onSystemBoard(c);
const byBoard = (a: Copy, b: Copy): number => (a.board < b.board ? -1 : a.board > b.board ? 1 : 0);

function wins(a: Copy, b: Copy): boolean {
  const ta = a.node.sharedAt ?? 0;
  const tb = b.node.sharedAt ?? 0;
  if (ta || tb) return ta > tb;
  return onSystemBoard(a) && !onSystemBoard(b);
}

function firstFilled(copies: Copy[]): ShareNode {
  const { node } = copies[0];
  return { ...node, ...Object.fromEntries(DEVICE_FIELDS.map((k) => [k, copies.find((c) => c.node[k]?.trim())?.node[k] ?? node[k]])) };
}

/**
 * The version of a shared thing that wins across the project: the newest. With no time on any copy,
 * those on system boards speak together, each particular from the first board (by id) to have it.
 */
export function newest(copies: Copy[], key: string): Copy | undefined {
  const same = copies.filter((c) => c.node.shared === key).sort(byBoard);
  if (!same.length) return undefined;
  const best = same.reduce((a, b) => (wins(b, a) ? b : a));
  return undatedOnSystem(best) ? { ...best, node: firstFilled(same.filter(undatedOnSystem)) } : best;
}

/** The device behind a key (what software runs on): the copy that wins, as for every shared thing. */
export function deviceOf(entries: Entry[], key: string): DeviceNode | undefined {
  return newest(entries, key)?.node;
}

/** The key of the device a thing runs on: its own, or for software that names none, that of the software it is linked to. */
export function runsOnOf(n: ShareNode, kind: Doc['kind'], entries: Entry[]): string | undefined {
  if (n.runsOn || kind !== 'software' || !n.shared) return n.runsOn;
  return newest(entries.filter((e) => e.node.runsOn), n.shared)?.node.runsOn;
}

/** A device's name as the host of software ("メインPC"), first line only. */
export const deviceName = (d: Pick<DeviceNode, 'text'>): string => d.text.split('\n')[0].trim();

/** The host name software takes from the device it runs on: the device's own, else its name. */
export const hostName = (d: Pick<DeviceNode, 'text' | 'host'>): string => d.host?.trim() || deviceName(d);

/**
 * A board brought up to date with its project (`entries`): shared nodes
 * take the particulars that win, software the host of the device it runs on (see `runsOnOf`).
 * Returns the same doc when nothing changed.
 */
export function pull(doc: Doc, entries: Entry[]): Doc {
  const others = entries.filter((e) => e.board !== doc.id);
  const project = [...catalog([doc]), ...others];
  let changed = false;
  const nodes = doc.nodes.map((n) => {
    if (!canShare(n)) return n;
    const own: Copy = { board: doc.id, kind: doc.kind, node: n };
    const best = n.shared ? newest([own, ...others], n.shared) : undefined;
    const taken = best && (undatedOnSystem(best) || wins(best, own)) ? takeFrom(n, best.node) : n;
    const runsOn = runsOnOf(n, doc.kind, project);
    const host = runsOn ? deviceOf(project, runsOn) : undefined;
    const next = host ? { ...taken, host: hostName(host), ip: host.ip } : taken;
    if (signature(next) === signature(n) && next.sharedAt === n.sharedAt) return n;
    changed = true;
    return next;
  });
  return changed ? { ...doc, nodes } : doc;
}

/**
 * `old`, an earlier state of the board `now`, with the particulars its shared devices have now (and
 * the host its software runs on): going back to a drawing takes no shared device back. A device no
 * longer on the board takes the newest of the project's `others`.
 */
export function withSharedNow(old: Doc, now: Doc, others: Doc[]): Doc {
  const here = catalog([now]);
  const elsewhere = catalog(others);
  let changed = false;
  const nodes = old.nodes.map((n) => {
    if (!canShare(n) || !n.shared) return n;
    const source = newest(here, n.shared) ?? newest(elsewhere, n.shared);
    if (!source || (signature(source.node) === signature(n) && source.node.sharedAt === n.sharedAt)) return n;
    changed = true;
    return takeFrom(n, source.node);
  });
  const next = changed ? { ...old, nodes } : old;
  return pull(next, catalog([next, ...others]));
}

/**
 * `step`, an earlier state of a board, with what its shared devices had changed between `was` and
 * `now`, two states of that board; the particulars alike in both stay as the step has them.
 */
export function takeNews(step: Doc, was: Doc, now: Doc): Doc {
  const inOf = (d: Doc) => new Map(d.nodes.filter(canShare).filter((n) => n.shared).map((n) => [n.shared, n]));
  const [before, after] = [inOf(was), inOf(now)];
  let changed = false;
  const nodes = step.nodes.map((n) => {
    const a = canShare(n) && n.shared ? before.get(n.shared) : undefined;
    const b = a && after.get(a.shared);
    const news = a && b ? DEVICE_FIELDS.filter((k) => (a[k] ?? '') !== (b[k] ?? '')) : [];
    if (!news.length) return n;
    changed = true;
    return { ...n, ...Object.fromEntries(news.map((k) => [k, b![k]])), sharedAt: b!.sharedAt } as Node;
  });
  return changed ? { ...step, nodes } : step;
}

/** Whether two states of a board differ in nothing but what it takes from the others: the particulars of its shared devices, and the host its software runs on. */
export function alikeButShared(a: Doc, b: Doc): boolean {
  const own = (d: Doc): Doc =>
    fitLegends({
      ...d,
      nodes: d.nodes.map((n) => {
        if (!canShare(n)) return n;
        if (n.shared) return { ...n, ...Object.fromEntries(DEVICE_FIELDS.map((k) => [k, ''])), sharedAt: 0 };
        return n.runsOn ? { ...n, host: '', ip: '' } : n;
      }),
    });
  return sameBoard({ ...own(a), revisions: undefined }, { ...own(b), revisions: undefined });
}

/** An edit of a shared device made on one board: its particulars before and after. */
export interface SharedEdit {
  was: ShareNode;
  now: ShareNode;
}

/** Whether `copy`, a copy of the device on another board, lacks something the edit changed. */
export const lacks = (copy: ShareNode, { was, now }: SharedEdit): boolean => DEVICE_FIELDS.some((k) => (was[k] ?? '') !== (now[k] ?? '') && (copy[k] ?? '') !== (now[k] ?? ''));

/** A new shared key. */
export const newKey = (): string => `sh_${Math.random().toString(36).slice(2, 10)}`;

/** Where else a shared thing appears: every other node with its key, on any board of the project. */
export const occurrences = (entries: Entry[], key: string | undefined, self: { board: string; node: string }): Entry[] =>
  key ? entries.filter((e) => e.node.shared === key && !(e.board === self.board && e.node.id === self.node)) : [];

/**
 * `doc` with the shared nodes whose particulars were edited since `prev` marked as changed `now`,
 * so they win over the other boards' copies; the same doc when none was. A mark never goes back,
 * whether by a step undone or by a clock behind the one the last change was marked by.
 */
export function stamp(prev: Doc, doc: Doc, now: number): Doc {
  const before = new Map(prev.nodes.filter(canShare).map((n) => [n.id, n]));
  let changed = false;
  const nodes = doc.nodes.map((n) => {
    if (!canShare(n) || !n.shared) return n;
    const was = before.get(n.id);
    if (!was || was.shared !== n.shared) return n;
    const last = was.sharedAt ?? 0;
    const at = signature(was) === signature(n) ? Math.max(last, n.sharedAt ?? 0) : Math.max(now, last + 1);
    if (at === (n.sharedAt ?? 0)) return n;
    changed = true;
    return { ...n, sharedAt: at };
  });
  return changed ? { ...doc, nodes } : doc;
}
