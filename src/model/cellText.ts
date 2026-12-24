import { type TextDelta, changedPart } from './delta';
import { type CellEdit, quantityOf } from './lists';
import type { TextAt } from './target';
import type { Doc } from './types';

export type CellField = Extract<TextAt['field'], 'text' | 'note' | 'label'>;

const CELL_FIELDS: ReadonlySet<string> = new Set<CellField>(['text', 'note', 'label']);
export const isCellField = (field: string): field is CellField => CELL_FIELDS.has(field);

interface CellText {
  value: string;
  placesInText: number[];
}

function cellText(text: string, field: CellField): CellText {
  const start = text.length - text.trimStart().length;
  const characters = [...text.trim().matchAll(/\s*[\r\n]\s*|[^]/g)];
  const line = characters.map(([c]) => (/[\r\n]/.test(c) ? ' ' : c)).join('');
  const value = field === 'text' ? quantityOf(line).name : line;
  const boundaries = [...characters.map((c) => start + c.index), start + text.trim().length];
  return { value, placesInText: boundaries.slice(0, value.length + 1) };
}

export function cellValue(doc: Doc, on: CellEdit['on'], ids: readonly string[], field: CellField): string | null {
  const row = new Set(ids);
  const items: readonly { id: string }[] = on === 'edge' ? doc.edges : doc.nodes;
  const texts = items.filter((x) => row.has(x.id)).map((x) => (x as Partial<Record<CellField, string>>)[field] ?? '');
  const shown = new Map(texts.filter((text) => text.trim()).map((text) => {
    const { value } = cellText(text, field);
    return [field === 'text' ? value : text.trim(), value];
  }));
  return shown.size > 1 ? null : ([...shown.values()][0] ?? '');
}

export function cellChange(text: string, field: CellField, raw: string): TextDelta {
  const to = raw.trim();
  if (field === 'text' && !to) return [];
  const { value, placesInText: places } = cellText(text, field);
  let at = 0;
  const change = changedPart(value, to).map((op) => {
    if ('insert' in op) return op;
    const from = places[at];
    at += 'retain' in op ? op.retain : op.delete;
    return 'retain' in op ? { retain: places[at] - from } : { delete: places[at] - from };
  });
  return places[0] ? [{ retain: places[0] }, ...change] : change;
}
