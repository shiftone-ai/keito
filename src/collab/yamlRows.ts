import { CommandRefusal } from './commandRefusal';
import type { Node } from '../model/types';

/** The rows of a board's YAML (see boardYaml.ts), and where in it each is. */

export type Fields = Record<string, unknown>;
export const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);

export const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** `same`, for values kept apart from each other, whose fields may be in another order. */
export const sameStored = (a: unknown, b: unknown): boolean => {
  const sorted = (_: string, v: unknown): unknown => (isFields(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v);
  return a === b || JSON.stringify(a ?? null, sorted) === JSON.stringify(b ?? null, sorted);
};
export const byId = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map((x) => [x.id, x]));
export const idsOf = (list: readonly { id: string }[]): string[] => list.map((x) => x.id);

export const SECTION: Record<Node['type'], string> = { device: 'devices', shape: 'shapes', sticky: 'shapes', text: 'shapes', junction: 'junctions', legend: 'legends', sequence: 'sequences', image: 'images', frame: 'areas' };
export const LINE_SECTIONS = ['cables', 'flows'];
export const SECTIONS = [...new Set(Object.values(SECTION)), ...LINE_SECTIONS];
export const isFrame = (n: Node) => n.type === 'frame';
export const placeOf = (n: Node): string => `${SECTION[n.type]}.${n.id}`;

export interface Row {
  /** '' for none. */
  id: string;
  at: string;
  fields: Fields;
}

export const rowsOf = (root: Fields, section: string): Row[] =>
  (Array.isArray(root[section]) ? (root[section] as unknown[]) : []).map((row, i) => {
    const place = `${section}[${i}]`;
    if (!isFields(row)) return refuse('malformed', place, 'マップ（id: … など）で書いてください');
    if ('id' in row && (typeof row.id !== 'string' || !row.id)) refuse('invalid', `${place}.id`, 'id は文字列で書いてください（数字だけの id は引用符で囲みます）。新しく足すものには、id の行を書かないでください');
    const id = (row.id as string | undefined) ?? '';
    return { id, at: id ? `${section}.${id}` : place, fields: row };
  });
export const lineRowsOf = (root: Fields): Row[] => LINE_SECTIONS.flatMap((section) => rowsOf(root, section));

export function refuse(reason: 'invalid' | 'missing' | 'malformed' | 'unsupported', at: string, detail: string): never {
  throw new CommandRefusal(reason, `command.yaml.${at}`, { detail });
}
