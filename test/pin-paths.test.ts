import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { writeBoardYaml } from '../src/collab/boardYaml';
import { boardLines, boardNodes } from '../src/collab/boards';
import { readCommand, writeCommand } from '../src/collab/commands';
import { noEdit } from '../src/collab/edits';
import { boardDoc, seedProject, writeEdit } from '../src/collab/model';
import { planRestore } from '../src/collab/restore';
import { startState } from '../src/collab/startState';
import { textPlace, writeWhole } from '../src/collab/typing';
import { pinComments } from '../src/model/comments';
import { SEQUENCE_SAMPLE, seqBands } from '../src/model/sequence';
import type { Doc, SequenceNode, StickyNode } from '../src/model/types';
import { blank } from './helpers';

const BOARD = 'board';
const SEQ = 'seq';
const LINE = 'PC -> SV: 再生開始 (OSC)';

const memoAt = (y: number, id = 'memo'): StickyNode => ({ id, type: 'sticky', x: 40, y, w: 160, h: 160, text: '確認する', color: 'yellow' });
const rowOf = (doc: Doc, item: number): number => seqBands(doc.nodes.find((n): n is SequenceNode => n.id === SEQ)!)[item].y - 80;

function project() {
  const ydoc = new Y.Doc();
  seedProject(ydoc, { id: 'project', title: '架空の展示', board: { id: BOARD, title: '起動手順', kind: 'sequence' }, shape: { id: SEQ, text: '', x: 0, y: 0, w: 0, h: 0 } });
  const read = () => boardDoc(ydoc, BOARD)!;
  const put = (item: number, id = 'memo') => {
    const edit = noEdit();
    edit.add = [{ node: memoAt(rowOf(read(), item), id), back: false }];
    ydoc.transact(() => writeEdit({ nodes: boardNodes(ydoc, BOARD)!, lines: boardLines(ydoc, BOARD)! }, edit));
  };
  return {
    ydoc,
    read,
    put,
    memo: (id = 'memo') => read().nodes.find((n): n is StickyNode => n.id === id)!,
    write: (text: string) => ydoc.transact(() => writeWhole(textPlace(ydoc, BOARD, { id: SEQ, field: 'text' })!, text)),
    apply(base: Doc, edit: (yaml: string) => string) {
      const yaml = edit(writeBoardYaml(base, 'base'));
      ydoc.transact(() => writeCommand(ydoc, readCommand({ type: 'applyYaml', board: BOARD, yaml }, () => base), 'uuid'));
    },
  };
}

describe('where a comment pinned on a shared board is, whatever changes the board', () => {
  it('follows its item through a source rewritten from YAML, told from one alike, and is pinned where YAML puts it', () => {
    const p = project();
    p.write(SEQUENCE_SAMPLE.replace('note over', 'PJ --> PC: OK\nnote over'));
    p.put(3);
    p.put(0, 'other');
    const [y, base] = [p.memo().y, p.read()];
    const twice = (yaml: string): string => yaml.replace(/^( *)PC -> PJ: 電源ON/m, '$1PC -> PJ: 準備\n$1PC -> PJ: 電源ON').replace(/^( *)SV --> PC: 再生中/m, '$1SV --> PC: 再生中\n$1PC -> PJ: 終了');
    p.apply(base, twice);
    expect(p.memo().on).toMatchObject({ item: 4 });
    expect(p.memo().y).toBeCloseTo(y + 42);

    const then = p.read();
    p.write(p.read().nodes[0].text.replace('PC -> PJ: 準備\n', ''));
    p.apply(then, (yaml) => yaml.replace(/(id: other[\s\S]*?pos: \[)[^\]]*/, `$1${40}, ${Math.round(rowOf(then, 2))}`));
    expect(p.memo('other')).toMatchObject({ y: Math.round(rowOf(then, 2)), on: { seq: SEQ } });
    p.apply(p.read(), (yaml) => yaml.replace(/ *- id: other[\s\S]*?size: \[[^\]]*\]\n/, ''));
    expect(p.read().nodes.map((n) => n.id)).toEqual([SEQ, 'memo']);
  });

  it('is as it was in a restored state, on an item since taken out and put elsewhere since', () => {
    const p = project();
    p.put(2);
    const then = structuredClone(p.read());
    p.write(SEQUENCE_SAMPLE.replace(`${LINE}\n`, ''));
    expect(p.memo().on?.lost).toBe(true);
    const gone = structuredClone(p.read());

    const back = planRestore(p.ydoc, BOARD, then)!;
    expect(back.after.nodes).toEqual(then.nodes);
    Y.applyUpdate(p.ydoc, back.update);
    p.write(SEQUENCE_SAMPLE.replace('PC -> PJ', 'PC -> PJ: 準備\nPC -> PJ'));
    expect(p.memo().on).toMatchObject({ item: 3 });

    Y.applyUpdate(p.ydoc, planRestore(p.ydoc, BOARD, gone)!.update);
    expect(p.memo()).toMatchObject({ y: (gone.nodes[1] as StickyNode).y, on: { lost: true } });
  });

  it('is shared with the boards of one machine, on the item it is on there', () => {
    const local = { ...blank(BOARD), kind: 'sequence' as const, meta: { title: '起動手順', project: '架空の展示' } };
    const nodes = (y: number) => [{ id: SEQ, type: 'sequence', x: 0.1, y: 0.2, w: 0, h: 0, text: SEQUENCE_SAMPLE } as SequenceNode, memoAt(y)];
    const board = pinComments(local, { ...local, nodes: nodes(rowOf({ ...local, nodes: nodes(0) }, 2)) });
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, startState('project', { title: '架空の展示', boards: [board] }));
    expect(boardDoc(ydoc, BOARD)!.nodes).toMatchObject(board.nodes);
  });

  it('is where another version put it, pinned to nothing, once that has moved it', () => {
    const p = project();
    p.put(2);
    const node = boardNodes(p.ydoc, BOARD)!.get('memo') as Y.Map<unknown>;
    node.set('pos', { x: 700, y: 20 });
    expect(p.memo()).toEqual({ ...memoAt(20), x: 700 });
    p.write(`PC -> PJ: 準備\n${SEQUENCE_SAMPLE}`);
    expect(p.memo()).toMatchObject({ x: 700, y: 20 });
  });

  it('is read on its item or as one whose item is gone, never failing the board, when what is held of its pin is broken', () => {
    const p = project();
    p.put(2);
    const node = boardNodes(p.ydoc, BOARD)!.get('memo') as Y.Map<unknown>;
    const on = node.get('on') as Record<string, unknown>;
    const nowhere = { from: null, to: null, sig: 'なし' };
    const end = (client: number, clock: number) => ({ item: { client, clock }, assoc: 0 });
    const client = (on.from as { item: { client: number } }).item.client;
    for (const broken of [{ ...nowhere, item: 0.5 }, { ...nowhere, item: 1e9 }, { from: end(client, 0.5), to: end(client, 0.5) }, { from: end(client, -1), to: end(client, -1) }, { from: end(-1, 0), to: end(0.5, 1e12) }]) {
      node.set('on', { ...on, ...broken });
      expect(p.read().nodes.map((n) => n.id)).toEqual([SEQ, 'memo']);
    }
  });

  it('stays on its item when a source too long to compare line by line is rewritten from YAML', () => {
    const p = project();
    const long = Array.from({ length: 30_000 }, (_, i) => `A -> B: ${i}`).join('\n');
    p.write(long);
    p.put(2);
    p.apply(p.read(), (yaml) => yaml.replace(/^( *)A -> B: 0$/m, '$1A -> B: 準備\n$1A -> B: 0'));
    expect(p.memo().on).toMatchObject({ item: 3 });
  }, 20_000);
});
