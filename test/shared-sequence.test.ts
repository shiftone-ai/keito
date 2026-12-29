import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSeed } from '../src/collab/model';
import { pinComments } from '../src/model/comments';
import { nodeRect } from '../src/model/geometry';
import { allIds } from '../src/model/ids';
import { makeNode } from '../src/model/presets';
import { SEQUENCE_SAMPLE, parseSequence } from '../src/model/sequence';
import type { Node, SequenceNode, StickyNode } from '../src/model/types';
import { type TextField, type TextRange, bindField } from '../src/ui/typing';
import { type RunningServer, seedData, startServer, storedEdits, until } from './collab';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

type Session = ReturnType<typeof import('../src/model/store').createEditSession>;

let data: string;
let seed: ProjectSeed;
let token: string;
let server: RunningServer;
const sessions: Session[] = [];

beforeEach(async () => {
  stubPage({ realTimers: true });
  ({ data, seed, token } = seedData('sequence'));
  server = await startServer(data);
});

afterEach(async () => {
  sessions.splice(0).forEach((s) => s.dispose());
  await server.kill();
  rmSync(data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function editor(local: Node[] = [], before: (session: Session) => void = () => {}) {
  const { createEditSession } = await import('../src/model/store');
  const session = createEditSession();
  sessions.push(session);
  await session.boot(versionedDisk([{ ...blank('local'), nodes: local }]).backend);
  before(session);
  await session.openCollab({ server: server.url, project: seed.id, token });
  const s = () => session.useStore.getState();
  const node = (id: string) => s().doc.nodes.find((n) => n.id === id);
  const source = () => node(seed.shape.id)?.text;
  const add = (kind: 'sticky' | 'rect' | 'sequence', text: string) => {
    const made = makeNode(kind, 600, 0, allIds(s().doc), text);
    s().mutate((d) => ({ ...d, nodes: [...d.nodes, made] }));
    return made.id;
  };
  const stored = () => until(() => s().saving === 'saved' && s().collab?.pending === 0, 5_000, 'the edits to be stored');
  return { session, s, node, source, add, stored };
}
type Editor = Awaited<ReturnType<typeof editor>>;

async function editorBeforeSequencesWereShared(): Promise<Editor> {
  vi.resetModules();
  vi.doMock('../src/collab/scope', async (original) => {
    const now = await original<typeof import('../src/collab/scope')>();
    return {
      ...now,
      isShared: (type: unknown) => type !== 'sequence' && now.isShared(type),
      sharedTakes: (what: Parameters<typeof now.sharedTakes>[0]) => what !== 'sequence' && now.sharedTakes(what),
    };
  });
  try {
    return await editor();
  } finally {
    vi.doUnmock('../src/collab/scope');
    vi.resetModules();
  }
}

function typeSource(e: Editor) {
  const session = e.s().typeInto({ id: seed.shape.id, field: 'text' }, false)!;
  let text = session.value();
  let range: TextRange = [text.length, text.length];
  const box = { gone: false };
  const field: TextField = { read: () => ({ text, range }), write: (t, r) => ([text, range] = [t, r]) };
  const typing = bindField(field, session, { gone: () => (box.gone = true) });
  return Object.assign(box, {
    session,
    typing,
    shows: () => text,
    caretAfter: (part: string) => (range = [text.indexOf(part) + part.length, text.indexOf(part) + part.length]),
    type(s: string, composing = false) {
      text = text.slice(0, range[0]) + s + text.slice(range[1]);
      range = [range[0] + s.length, range[0] + s.length];
      typing.input(composing);
    },
  });
}

const messages = (source = ''): string[] => parseSequence(source).items.map((it) => it.text);

describe('a sequence diagram on a shared board', () => {
  it('keeps what two editors type into its source at once, a line not finished and a conversion among it; each undoes only their own; kept through a killed server', async () => {
    const a = await editor();
    const b = await editor();
    expect(a.source()).toBe(SEQUENCE_SAMPLE);
    const [ta, tb] = [typeSource(a), typeSource(b)];

    ta.type('\nPC -> ');
    tb.caretAfter('title: ');
    tb.typing.compositionStart();
    tb.type('朝の', true);
    await until(() => b.source()?.endsWith('PC -> ') === true, 5_000, 'the unfinished line on the other board');
    expect(messages(b.source())).toEqual(messages(SEQUENCE_SAMPLE));
    tb.typing.compositionEnd();
    await until(() => ta.shows().startsWith('title: 朝の起動'), 5_000, 'the conversion in the other field');
    ta.typing.insert('PJ: 明るさ\nPJ --> PC: 完了');
    const both = `${SEQUENCE_SAMPLE.replace('title: ', 'title: 朝の')}\nPC -> PJ: 明るさ\nPJ --> PC: 完了`;
    await until(() => a.source() === both && b.source() === both, 5_000, 'both editors to have both sources');
    expect(messages(b.source()).slice(-2)).toEqual(['明るさ', '完了']);

    ta.session.end(true);
    tb.session.end(true);
    b.s().undo();
    await until(() => a.source() === both.replace('朝の', ''), 5_000, 'the undo to reach the other editor');
    b.s().redo();
    await Promise.all([a.stored(), b.stored()]);
    await until(() => a.source() === both, 5_000, 'the redo to reach the other editor');

    await server.kill();
    server = await startServer(data);
    const c = await editor();
    expect(c.s().doc).toEqual(a.s().doc);
  });

  it('is drawn from the source received without an edit sent back, and keeps the size one gives it with the source the other types', async () => {
    const a = await editor();
    const b = await editor();
    const typed = typeSource(a);
    typed.type('\nPC -> PJ: 電源OFF');
    b.s().updateNode(seed.shape.id, { w: 900, h: 700 });
    b.s().updateNode(seed.shape.id, { fontSize: 14 } as Partial<SequenceNode>);
    await until(() => b.source() === typed.shows() && a.node(seed.shape.id)?.w === 900 && 'fontSize' in a.node(seed.shape.id)!, 5_000, 'each to have the other’s edit');
    await Promise.all([a.stored(), b.stored()]);
    expect(b.s().doc.nodes).toEqual(a.s().doc.nodes);
    expect(nodeRect(b.node(seed.shape.id)!)).toEqual(nodeRect(a.node(seed.shape.id)!));
    expect(storedEdits(data, seed.id)).toBe(3);
  });

  it('ends the typing into its source when the other editor takes it off, without bringing it back', async () => {
    const a = await editor();
    const b = await editor();
    const typed = typeSource(a);
    typed.type('\nPC -> ');
    await until(() => b.source() === typed.shows(), 5_000, 'the typing to reach the other editor');
    b.s().removeIds([seed.shape.id]);
    await until(() => typed.gone, 5_000, 'the typing to end');
    typed.type('PJ: 電源OFF');
    await Promise.all([a.stored(), b.stored()]);
    expect([a.node(seed.shape.id), b.node(seed.shape.id)]).toEqual([undefined, undefined]);
  });

  it('is what a sequence board added to the project starts with, for everyone, and no step to undo', async () => {
    const a = await editor();
    const b = await editor();
    a.s().collab!.manage.add('終了手順', 'sequence');
    const added = a.s().doc.id;
    expect(a.s().doc).toMatchObject({ kind: 'sequence', nodes: [{ type: 'sequence', text: SEQUENCE_SAMPLE }] });
    expect(a.s().collab?.undo).toBe(false);
    await until(() => b.s().others.some((d) => d.id === added), 5_000, 'the board to reach the other editor');
    expect(b.s().others.find((d) => d.id === added)?.nodes).toEqual(a.s().doc.nodes);
  });

  it('is pasted from a board of this machine with the comment on it, pinned to the copy', async () => {
    const diagram = makeNode('sequence', 0, 0, new Set(), SEQUENCE_SAMPLE);
    const comment = makeNode('sticky', 100, 150, new Set(), '確認する');
    const { nodes } = pinComments(blank('local'), { ...blank('local'), nodes: [diagram, comment] });
    expect(nodes[1]).toHaveProperty('on.seq', diagram.id);
    const a = await editor(nodes, (session) => {
      session.useStore.getState().select(nodes.map((n) => n.id));
      session.copySelection();
    });
    const b = await editor();
    await a.session.pasteClipboard();
    await until(() => b.s().doc.nodes.length === 3, 5_000, 'the copies to reach the other editor');
    const [, copy, note] = b.s().doc.nodes;
    expect([copy, note]).toMatchObject([{ type: 'sequence', text: SEQUENCE_SAMPLE }, { type: 'sticky', text: '確認する', on: { ...(nodes[1] as StickyNode).on, seq: copy.id } }]);
  });

  it('is left out of the board by the app before it was shared, and stays as it was whatever is edited there', async () => {
    const a = await editor();
    const note = a.add('sticky', '確認する');
    await a.stored();
    const old = await editorBeforeSequencesWereShared();
    expect(old.s().doc.nodes.map((n) => n.id)).toEqual([note]);

    old.s().updateNode(note, { x: 40, y: 80 });
    const box = old.add('rect', '控え');
    old.s().setDoc({ ...old.s().doc, nodes: [...old.s().doc.nodes].reverse() }, true, new Set([box]));
    const gone = old.add('rect', '消す');
    old.s().removeIds([gone]);
    old.s().undo();
    old.s().removeIds(old.s().doc.nodes.map((n) => n.id));
    await old.stored();
    await until(() => a.s().doc.nodes.length === 1, 5_000, 'the edits to reach the editor');
    const { nodes } = a.s().doc;
    expect(nodes).toMatchObject([{ id: seed.shape.id, type: 'sequence', text: SEQUENCE_SAMPLE, w: 0, h: 0 }]);

    await server.kill();
    server = await startServer(data);
    expect((await editor()).s().doc.nodes).toEqual(nodes);
  });
});
