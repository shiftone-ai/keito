import { describe, expect, it } from 'vitest';
import { cellChange, cellValue } from '../src/model/cellText';
import type { TextDelta } from '../src/model/delta';
import { makeDevice, presetOf } from '../src/model/presets';
import { blank } from './helpers';

function changed(text: string, delta: TextDelta): string {
  let at = 0;
  let out = '';
  for (const op of delta) {
    if ('insert' in op) out += op.insert;
    else {
      const n = 'retain' in op ? op.retain : op.delete;
      if ('retain' in op) out += text.slice(at, at + n);
      at += n;
    }
  }
  return out + text.slice(at);
}

describe('a list cell for texts changed in part', () => {
  it.each([
    ['text', 'LED\n プロセッサ x2', 'LED 新プロセッサ', 'LED\n 新プロセッサ x2'],
    ['text', 'スピーカー×2', 'スピーカー右', 'スピーカー右×2'],
    ['text', ' カメラ x2', '', ' カメラ x2'],
    ['label', '本線\n予備', '主本線 予備', '主本線\n予備'],
    ['note', ' 要確認\n', '確認済み', ' 確認済み\n'],
    ['note', '', '借用', '借用'],
    ['note', '😀', '😁', '😁'],
  ] as const)('%s %j filled in as %j becomes %j', (field, was, value, now) => {
    expect(changed(was, cellChange(was, field, value))).toBe(now);
  });

  it('is filled in from the name the list shows, one count left out', () => {
    const pc = { ...makeDevice(presetOf('pc')!, 0, 0, new Set()), text: 'LED x3 x2' };
    expect(cellValue({ ...blank('b'), nodes: [pc] }, 'node', [pc.id], 'text')).toBe('LED x3');
  });

  it('is filled in from the note its devices have, and not where they have different ones', () => {
    const row = (...notes: string[]) => {
      const taken = new Set<string>();
      const nodes = notes.map((note) => ({ ...makeDevice(presetOf('pc')!, 0, 0, taken), note }));
      return cellValue({ ...blank('b'), nodes }, 'node', nodes.map((n) => n.id), 'note');
    };
    expect(row('要確認', '', '要確認\n')).toBe('要確認');
    expect(row('要確認', '借用')).toBeNull();
    expect(row('A\nB', 'A B')).toBeNull();
  });
});
