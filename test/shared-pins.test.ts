import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSeed } from '../src/collab/model';
import { pinLabel } from '../src/model/comments';
import { allIds } from '../src/model/ids';
import { makeNode } from '../src/model/presets';
import { seqBands } from '../src/model/sequence';
import type { Node, SequenceNode, StickyNode } from '../src/model/types';
import { type Relay, type RunningServer, seedData, startRelay, startServer, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

let data: string;
let seed: ProjectSeed;
let token: string;
let server: RunningServer;
const relays: Relay[] = [];
const sessions: Session[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData('sequence'));
  server = await startServer(data);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await Promise.all(relays.splice(0).map((r) => r.close()));
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function editor(url = server.url) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession();
  sessions.push(session);
  await session.boot(versionedDisk([blank('local')]).backend);
  await session.openCollab({ server: url, project: seed.id, token });
  const s = () => session.useStore.getState();
  const node = (id: string) => s().doc.nodes.find((n) => n.id === id);
  const diagram = () => node(seed.shape.id) as SequenceNode;
  const memo = (id: string) => node(id) as StickyNode;
  const overRow = (item: number) => ({ x: 40, y: seqBands(diagram())[item].y - 78, h: 160 });
  return {
    session,
    s,
    node,
    diagram,
    memo,
    overRow,
    put(item: number, text = '確認する') {
      const at = overRow(item);
      const made: Node = { ...makeNode('sticky', 0, 0, allIds(s().doc), text), ...at };
      s().mutate((d) => ({ ...d, nodes: [...d.nodes, made] }));
      return made.id;
    },
    change(from: string, to: string) {
      const typing = s().typeInto({ id: seed.shape.id, field: 'text' }, false)!;
      const at = typing.value().indexOf(from);
      expect(at).toBeGreaterThanOrEqual(0);
      typing.edit([{ retain: at }, { delete: from.length }, { insert: to }]);
      typing.end(true);
    },
    about: (id: string) => pinLabel(s().doc, memo(id)),
    offRow: (id: string) => memo(id).y - seqBands(diagram())[memo(id).on!.item].y,
    stored: () => until(() => s().saving === 'saved' && s().collab?.pending === 0, 5_000, 'the edits to be stored'),
  };
}
type Editor = Awaited<ReturnType<typeof editor>>;

async function same(...editors: Editor[]): Promise<void> {
  await Promise.all(editors.map((e) => e.stored()));
  const boards = () => editors.map((e) => JSON.stringify(e.s().doc.nodes));
  await until(() => new Set(boards()).size === 1, 5_000, 'the boards to be the same');
}

const ABOUT = '起動シーケンス › 制御PC → コンテンツサーバー: 再生開始 (OSC)';

describe('a comment on a sequence diagram of a shared board', () => {
  it('stays on its item, at one place on every screen, when two editors apart from each other add lines above it; undoing one’s own leaves the other’s', async () => {
    const relay = await startRelay(server.url);
    relays.push(relay);
    const a = await editor();
    const b = await editor(relay.url);
    const id = b.put(2);
    await same(a, b);
    const put = a.memo(id);
    expect(a.about(id)).toEqual({ text: ABOUT, lost: false });

    relay.cut();
    await until(() => b.s().collab?.link !== 'online', 5_000, 'the editor to be offline');
    a.change('PC -> PJ', 'PC -> PJ: 準備\nPC -> PJ');
    b.change('PJ --> PC: OK', 'PJ --> PC: OK\nPC -> PJ: 入力切替\nPJ --> PC: 切替完了');
    relay.reopen();
    await until(() => a.diagram().text === b.diagram().text && a.diagram().text.includes('切替完了') && b.diagram().text.includes('準備'), 20_000, 'each to have the other’s lines');
    await same(a, b);
    for (const e of [a, b]) {
      expect(e.memo(id).on).toMatchObject({ item: 5 });
      expect(e.about(id)).toEqual({ text: ABOUT, lost: false });
      expect(e.memo(id).y).toBeCloseTo(put.y + 3 * 42);
    }

    a.s().undo();
    await until(() => !b.diagram().text.includes('準備'), 5_000, 'the undo to reach the other editor');
    await same(a, b);
    expect(b.diagram().text).toContain('切替完了');
    expect(b.memo(id).y).toBeCloseTo(put.y + 2 * 42);
    expect(b.about(id)).toEqual({ text: ABOUT, lost: false });
  }, 40_000);

  it('says its item is gone where it was, and is on it again once that is undone, edited since it was put there or not', async () => {
    const a = await editor();
    const b = await editor();
    const id = b.put(2);
    await same(a, b);
    const { y } = b.memo(id);
    a.change('再生開始 (OSC)', '頭出し');
    a.change('PC -> SV: 頭出し\n', '');
    await until(() => b.about(id)?.lost === true, 5_000, 'the notice');
    await same(a, b);
    expect(Math.abs(b.memo(id).y - y)).toBeLessThan(10);
    a.s().undo();
    await until(() => b.about(id)?.lost === false, 5_000, 'the comment to be on its item again');
    await same(a, b);
    expect(b.about(id)?.text).toContain('頭出し');
    a.s().redo();
    await until(() => b.about(id)?.lost === true, 5_000, 'the notice again');
    a.s().undo();
    a.s().undo();
    await until(() => b.about(id)?.text === ABOUT, 5_000, 'the line as it was');
    await same(a, b);
    expect(b.memo(id).y).toBeCloseTo(y);
  });

  it('stays where it is when its diagram is taken off, and is on the same item again once that is undone', async () => {
    const a = await editor();
    const b = await editor();
    a.change('PC -> SV', 'PJ --> PC: OK\nPC -> SV');
    await same(a, b);
    const id = b.put(2);
    await same(a, b);
    a.s().updateNode(seed.shape.id, { x: 500, y: 300 });
    a.change('PC -> PJ', 'PC -> PJ: 準備\nPC -> PJ');
    await same(a, b);
    const before = b.memo(id);
    expect(before.on).toMatchObject({ item: 3 });
    a.s().removeIds([seed.shape.id]);
    await until(() => b.about(id)?.lost === true, 5_000, 'the notice');
    await same(a, b);
    expect([b.memo(id).x, b.memo(id).y]).toEqual([before.x, before.y]);
    a.s().undo();
    await until(() => b.about(id)?.lost === false, 5_000, 'the comment to be on its item again');
    await same(a, b);
    expect(b.memo(id)).toEqual(before);
  });

  it('is on the item it is moved to, and back on the first, at its place, once the move is undone', async () => {
    const a = await editor();
    const b = await editor();
    const id = b.put(2);
    await same(a, b);
    a.change('PC -> PJ', 'PC -> PJ: 準備\nPC -> PJ');
    await same(a, b);
    const before = b.memo(id);
    a.s().updateNode(id, a.overRow(5), true);
    await same(a, b);
    expect(b.about(id)?.text).toContain('再生中');
    b.change('PC -> PJ: 準備\n', '');
    await same(a, b);
    expect(b.memo(id).on).toMatchObject({ item: 4 });
    a.s().undo();
    await same(a, b);
    expect(b.about(id)).toEqual({ text: ABOUT, lost: false });
    expect(b.memo(id).y).toBeCloseTo(before.y - 42);
  });

  it('follows the diagram as it is dragged', async () => {
    const a = await editor();
    const b = await editor();
    const id = b.put(2);
    await same(a, b);
    const { x, y } = a.memo(id);
    a.s().checkpoint();
    a.s().updateNode(seed.shape.id, { x: 200, y: 100 }, false);
    expect(a.memo(id)).toMatchObject({ x: x + 200, y: expect.closeTo(y + 100) });
    a.s().commitOperation();
    await same(a, b);
    expect(b.memo(id)).toMatchObject({ x: x + 200, y: expect.closeTo(y + 100) });
  });
});
