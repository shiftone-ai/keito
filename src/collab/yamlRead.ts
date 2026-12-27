import { fromRows, toRows } from '../model/dsl';
import { freshId, idsFor, shareIds } from '../model/ids';
import { parsePort, presetOf } from '../model/presets';
import { isSignal } from '../model/signals';
import type { Doc } from '../model/types';
import { type Fields, LINE_SECTIONS, type Row, SECTIONS, byId, idsOf, isFields, isFrame, refuse, rowsOf, same } from './yamlRows';

/** Reading a shared board's YAML (see boardYaml.ts) strictly: what it says is what the board gets, or it is refused. */

function withSignalsDefined(doc: Doc): Doc {
  const used = [...doc.edges.map((e) => e.signal), ...doc.nodes.flatMap((n) => (n.type === 'device' ? n.ports.map((p) => p.signal) : []))];
  const signals = [...new Set(used)].filter((id) => !isSignal(id)).map((id) => ({ id, label: id, prefix: id, color: '#475569' }));
  return signals.length ? { ...doc, signals } : doc;
}

/** Data as a YAML holds it: without what is undefined, and with no number that is none. */
const plain = (rows: Fields): Fields =>
  JSON.parse(JSON.stringify(rows, (key, v) => (typeof v === 'number' && !Number.isFinite(v) ? refuse('invalid', key, '数を書いてください（.inf と .nan は使えません）') : v)));

/** A board as its YAML reads: every value as it is stored. */
export const asRead = (doc: Doc): Doc => fromRows(plain(toRows(doc, true)), withSignalsDefined(doc), false, true);

/** The board `root`, a YAML edited from `base`, says: every item of it as written, or it is refused. `was`: `base` as its own YAML reads. */
export function readEdited(root: Fields, base: Doc, was: Doc, newId: () => string): Doc {
  const unshare = shareIds(base.id);
  try {
    const written = plain(identified(root, base, was, newId));
    const edited = fromRows(written, withSignalsDefined(base), false, true);
    checkRead(written, root, edited, plain(toRows(base, true)), was);
    return edited;
  } finally {
    unshare();
  }
}

const folded = (name: unknown): string => String(name).normalize('NFKC').trim().toLowerCase();

function onlyKeys(row: Fields, keys: readonly string[], at: string): void {
  const other = Object.keys(row).find((key) => !keys.includes(key));
  if (other !== undefined) refuse('malformed', `${at}.${other}`, `ここに書ける項目は ${keys.join('・')} だけです`);
}

/** Refuses a list that gives an id `was` does not have, or one twice, or that leaves one out and has its name again without an id. */
function checkIds(rows: readonly { id?: string; name: string; at: string }[], was: readonly { id: string; name: string }[]): void {
  const had = new Set(idsOf(was));
  const given = new Set<string>();
  for (const { id, at } of rows) {
    if (id === undefined) continue;
    if (!had.has(id)) refuse('invalid', `${at}.id`, `id "${id}" は、取り出した時点のここにはありません。新しく足すものには id を書かないでください`);
    if (given.has(id)) refuse('invalid', `${at}.id`, `id "${id}" が重複しています。新しく足すものには id を書かないでください`);
    given.add(id);
  }
  const gone = new Set(was.filter(({ id }) => !given.has(id)).map(({ name }) => folded(name)));
  const again = rows.find(({ id, name }) => id === undefined && gone.has(folded(name)));
  if (again) refuse('invalid', `${again.at}.id`, `"${again.name}" は取り出した時点からありますが、id が書かれていません。shared yaml で取り出し直し、id を残して直してください`);
}

const SIDE_LISTS = ['in', 'out'] as const;

/**
 * The YAML with every port, area and end of a line under the id it has on the board. What is written
 * without one is new; an end may give its port by a name only one port of the device has.
 */
function identified(root: Fields, base: Doc, was: Doc, newId: () => string): Fields {
  const before = byId(was.nodes);
  const known = new Set([...(base.signals ?? []).map(({ id }) => id), ...was.nodes.flatMap((n) => (n.type === 'device' ? n.ports.map((p) => p.signal) : []))]);
  const taken = idsFor(base);
  /** The rows of a section, each with an id. */
  const named = (section: string, prefixOf: (fields: Fields) => string): Row[] =>
    rowsOf(root, section).map((row) => {
      if (row.id && /[.\s]/.test(row.id) && !before.has(row.id) && !was.edges.some((e) => e.id === row.id)) refuse('invalid', `${row.at}.id`, '新しい id に「.」と空白は使えません');
      return { ...row, id: row.id || freshId(taken, prefixOf(row.fields)) };
    });
  const ports = new Map<string, Map<string, { id: string; name: string }>>();

  const deviceRows = named('devices', ({ preset }) => presetOf(String(preset ?? ''))?.key ?? 'dev');
  const devices = deviceRows.map(({ id, at, fields }) => {
    const old = before.get(id);
    const there = old?.type === 'device' ? old.ports : undefined;
    const preset = fields.in === undefined && fields.out === undefined ? presetOf(String(fields.preset ?? '')) : undefined;
    const listed = SIDE_LISTS.flatMap((side) => {
      const list = preset ? preset[side] : fields[side];
      return !Array.isArray(list) ? [] : list.map((row: unknown, i) => {
        const place = `${at}.${side}[${i}]`;
        if (!isFields(row)) {
          const { name, signal } = parsePort(String(row), 'left', '');
          if (!preset && row !== `${name}:${signal}`) refuse('invalid', place, `ポートは「名前:種別」（LAN:lan など）か { name: …, type: … } で書いてください: ${String(row)}`);
          return { side, at: place, id: undefined, name, type: signal };
        }
        onlyKeys(row, ['id', 'name', 'type'], place);
        const { id: own, name, type } = row;
        if (typeof name !== 'string' || typeof type !== 'string') return refuse('malformed', place, 'ポートの name と type を文字列で書いてください');
        if (own != null && typeof own !== 'string') return refuse('invalid', `${place}.id`, 'id は文字列で書いてください（数字だけの id は引用符で囲みます）');
        return { side, at: place, id: own ?? undefined, name, type };
      });
    });
    const unknown = listed.find(({ type }) => !isSignal(type) && !known.has(type));
    if (unknown) refuse('invalid', `${unknown.at}.type`, `種別 "${unknown.type}" は使えません`);
    checkIds(listed, there ?? listed.flatMap(({ id: own, name }) => (own === undefined ? [] : [{ id: own, name }])));
    const own = new Map<string, { id: string; name: string }>();
    const rows = listed.map(({ side, id: given, name, type }) => {
      const port = { id: there && given !== undefined ? given : newId(), name };
      own.set(given ?? port.id, port);
      return { side, row: { ...port, type } };
    });
    ports.set(id, own);
    const lists = SIDE_LISTS.filter((side) => preset || Array.isArray(fields[side])).map((side) => [side, rows.filter((x) => x.side === side).map((x) => x.row)]);
    return { ...fields, id, ...Object.fromEntries(lists) };
  });

  const areaRows = rowsOf(root, 'areas');
  checkIds(areaRows.map(({ id, at, fields }) => ({ id: id || undefined, name: String(fields.name ?? ''), at })), was.nodes.filter(isFrame).map(({ id, text }) => ({ id, name: text })));

  const others = OTHER_SECTIONS.map(([section, prefixOf]): [string, Row[]] => [section, named(section, prefixOf)]);
  const present = [...idsOf(deviceRows), ...others.flatMap(([, rows]) => idsOf(rows))];
  const endOf = (ref: unknown, at: string): Fields => {
    if (isFields(ref)) {
      onlyKeys(ref, ['device', 'port'], at);
      const { device, port: given } = ref;
      if (typeof device !== 'string' || !present.includes(device)) return refuse('missing', `${at}.device`, `id "${String(device)}" の要素がありません`);
      if (given == null) return { device };
      const port = typeof given === 'string' ? ports.get(device)?.get(given) : undefined;
      return port ? { device, port: port.id } : refuse('missing', `${at}.port`, `機材 "${device}" の in・out に、id "${String(given)}" のポートがありません`);
    }
    const written = String(ref ?? '');
    const found = present.flatMap((device): Fields[] => {
      if (device === written) return [{ device }];
      return written.startsWith(`${device}.`) ? [...(ports.get(device)?.values() ?? [])].filter((p) => `${device}.${p.name}` === written).map((p) => ({ device, port: p.id })) : [];
    });
    if (!found.length) return refuse('missing', present.some((id) => written.startsWith(`${id}.`)) ? `${at}.port` : at, `"${written}" という要素かポートがありません。id と名前は、全角・半角と大文字・小文字も同じに書きます。ポートは機材の in・out に足してください`);
    if (found.length > 1) return refuse('invalid', `${at}.port`, `"${written}" に当てはまるものが複数あります。{ device: <機材の id>, port: <ポートの id> } の形で書いてください`);
    return found[0];
  };
  const lists: Record<string, Fields[]> = {
    devices,
    areas: areaRows.map(({ id, fields }) => ({ ...fields, id: id || freshId(taken, 'area') })),
    ...Object.fromEntries(others.map(([section, rows]) => [section, rows.map(({ id, fields }) => ({ ...fields, id }))])),
    ...Object.fromEntries(LINE_SECTIONS.map((section) => [section, named(section, () => 'e').map(({ id, at, fields }) => ({ ...fields, id, from: endOf(fields.from, `${at}.from`), to: endOf(fields.to, `${at}.to`) }))])),
  };
  return { ...root, ...Object.fromEntries(Object.entries(lists).filter(([section]) => Array.isArray(root[section]))) };
}

const OTHER_SECTIONS: readonly [string, (fields: Fields) => string][] = [
  ['shapes', ({ shape }) => (shape === 'sticky' ? 'note' : 'n')],
  ['junctions', () => 'j'],
  ['legends', () => 'legend'],
  ['sequences', () => 'seq'],
  ['images', () => 'img'],
];

/** What a row put in may leave out, for the board to say; anything else it does not have goes without. */
const LEFT_TO_BOARD: Record<string, readonly string[]> = {
  devices: ['pos', 'in', 'out'],
  shapes: ['shape', 'color', 'pos', 'size'],
  junctions: ['pos'],
  legends: ['pos', 'width', 'title'],
  sequences: ['pos'],
  cables: ['type'],
};
const TEXT_KEYS = ['maker', 'model', 'url', 'note'];
const LABEL_KEYS = ['label', 'note', 'color', 'fontSize', 'labelAt', 'route', 'stacked', 'dash', 'fromSide', 'fromAt', 'toSide', 'toAt'];
/** What a row may give with nothing in it, to go without. */
const CLEARED: Record<string, readonly string[]> = {
  devices: [...TEXT_KEYS, 'category', 'area', 'vendor', 'ip', 'host', 'shared', 'runsOn', 'qty', 'price', 'watts', 'capacity', 'color', 'venue'],
  shapes: ['fontSize', 'bold', 'fill', 'dash', 'done'],
  areas: ['color', 'fontSize', 'bold'],
  legends: ['names', 'hidden', 'devices'],
  sequences: ['size', 'fontSize'],
  images: ['under', 'opacity', 'caption', 'captionAt', 'fontSize'],
  cables: [...LABEL_KEYS, ...TEXT_KEYS, 'length', 'cableId', 'spec', 'arrow', 'tag', 'showId', 'showLength', 'showProtocol', 'tidied'],
  flows: [...LABEL_KEYS, 'arrow', 'tidied'],
};
/** The values a board's YAML does not write out: what goes without says the same. */
const UNWRITTEN: Record<string, Fields> = {
  devices: { color: 'gray', width: 180, venue: false },
  shapes: { fill: 'tint', dash: false, done: false },
  areas: { color: 'gray' },
  legends: { devices: false },
  images: { under: false, captionAt: 'bottom' },
  cables: { arrow: 'none', tidied: false },
  flows: { arrow: 'end', tidied: false },
};
/** The numbers a row may give, from the least to the most; a board may hold others, which stay as they are until changed. */
const ALONG_LINE = { labelAt: [0.04, 0.96], fromAt: [0, 1], toAt: [0, 1], fontSize: [1, 200] } as const;
const LIMITS: Record<string, Readonly<Record<string, readonly [number, number]>>> = {
  devices: { width: [40, 4000], qty: [1, Infinity] },
  shapes: { fontSize: [6, 200] },
  legends: { width: [120, 4000] },
  cables: ALONG_LINE,
  flows: ALONG_LINE,
};
const LISTS_IN_ORDER = ['equipment', 'cables', 'network', 'summary', 'comms'];

const isEmpty = (v: unknown): boolean => v == null || v === '' || (typeof v === 'object' && !Object.keys(v).length);
const endRead = (v: unknown): unknown => (typeof v === 'string' ? { device: v } : v);
const shownIn = (v: unknown): string => JSON.stringify(v ?? null);

/**
 * Refuses a YAML with an item the board would not have as written: read as something else, passed
 * over, or made up for one left out. `edited`, the board as read, is written out again and set
 * beside `written`; what is as `before`, the YAML it was edited from, has it is not looked at.
 */
function checkRead(written: Fields, root: Fields, edited: Doc, before: Fields, was: Doc): void {
  const [back, beforeRead] = [edited, was].map((doc) => plain(toRows(doc, true)));
  const other = [...new Set([...Object.keys(written), ...Object.keys(before)])].find((key) => key !== 'base' && key !== 'listOrder' && !SECTIONS.includes(key) && !same(written[key], before[key]));
  if (other) refuse('unsupported', other, 'ボードの設定と、書式にない項目は、shared apply では変えられません');

  const differs = (at: string, given: unknown, read: unknown): never =>
    refuse('invalid', at, given === undefined ? `この項目を省くと ${shownIn(read)} になります。書いたうえで反映してください` : `書かれた値 ${shownIn(given)} は使えません${read === undefined ? '' : `（${shownIn(read)} と読まれます）`}。項目の名前と値の書き方を確かめてください`);

  for (const section of SECTIONS) {
    const [olds, reads, news] = [before, beforeRead, back].map((from) => byId(rowsOf(from, section).map(({ id, fields }) => ({ ...fields, id }) as Fields & { id: string })));
    const places = rowsOf(root, section);
    rowsOf(written, section).forEach(({ id, fields }, i) => {
      const { at } = places[i];
      const [old, now] = [olds.get(id), news.get(id) as Fields | undefined];
      if (!now) return refuse('invalid', `${at}.${section === 'areas' ? 'rect' : 'id'}`, section === 'areas' ? 'エリア枠には rect: [x, y, 幅, 高さ] を書いてください' : `id "${id}" は、ほかの要素に使われています`);
      for (const key of new Set([...Object.keys(fields), ...Object.keys(now)])) {
        const [given, got] = [fields[key], now[key]];
        const isEnd = key === 'from' || key === 'to';
        const then = isEnd ? endRead(old?.[key]) : old?.[key];
        const known = key in now || then !== undefined || !!CLEARED[section]?.includes(key);
        if (old && known && same(given, then)) continue;
        if (given === undefined && !isEmpty(then) && key in now) differs(`${at}.${key}`, given, got);
        const [least, most] = LIMITS[section]?.[key] ?? [-Infinity, Infinity];
        if (typeof given === 'number' && (given < least || given > most)) refuse('invalid', `${at}.${key}`, `${key} は ${least} 以上${most === Infinity ? '' : `、${most} 以下`}で書いてください`);
        if ((key === 'qty' && typeof given === 'number' && !Number.isInteger(given)) || (key === 'route' && Array.isArray(given) && given.length === 1)) differs(`${at}.${key}`, given, undefined);
        if (!isEmpty(then) && same(reads.get(id)?.[key], got)) differs(`${at}.${key}`, given, got);
        if (known && same(given, isEnd ? endRead(got) : got)) continue;
        if ((key === 'in' || key === 'out') && Array.isArray(given) && Array.isArray(got)) {
          const rowsThen = old ? ([old.in, old.out].flat() as unknown[]) : [];
          const wrong = given.findIndex((row, k) => !same(row, got[k]) && !rowsThen.some((then) => same(then, row)));
          if (wrong >= 0) differs(`${at}.${key}[${wrong}]`, given[wrong], got[wrong]);
          continue;
        }
        if (!old && key === 'preset' && presetOf(String(given))) continue;
        if (given === undefined && ((key === 'area' && !old?.area) || (!old && (LEFT_TO_BOARD[section]?.includes(key) || (key === 'category' && !isEmpty(fields.preset)))))) continue;
        if (known && isEmpty(got) && isEmpty(given)) continue;
        if (got === undefined && key in (UNWRITTEN[section] ?? {}) && same(given, UNWRITTEN[section][key])) continue;
        differs(`${at}.${key}`, given, got);
      }
    });
    if (news.size > rowsOf(written, section).length) refuse('invalid', section, '書かれていない要素が足されます。機材の area には、areas にあるエリア枠の名前を書いてください');
  }

  if (written.listOrder != null && !isFields(written.listOrder)) refuse('invalid', 'listOrder', '表の名前ごとに、id の一覧を書いてください');
  const there = new Set(idsOf([...edited.nodes, ...edited.edges]));
  const orderThen = (before.listOrder ?? {}) as Fields;
  for (const [list, ids] of Object.entries((written.listOrder ?? {}) as Fields)) {
    if (same(ids, orderThen[list])) continue;
    const at = `listOrder.${list}`;
    if (!LISTS_IN_ORDER.includes(list)) refuse('invalid', at, `表の名前は ${LISTS_IN_ORDER.join('・')} のどれかです`);
    if (ids === null) continue;
    if (!Array.isArray(ids)) return refuse('invalid', at, 'id の一覧を [ ] で書いてください');
    const wrong = ids.find((id, i) => !there.has(id as string) || ids.indexOf(id) !== i);
    if (wrong !== undefined) refuse('invalid', at, `id "${String(wrong)}" の要素がないか、重複しています`);
  }
}
