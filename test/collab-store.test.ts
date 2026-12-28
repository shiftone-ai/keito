import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Server } from '@hocuspocus/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { pictureStore } from '../server/collab/pictureStore';
import { collabServer } from '../server/collab/server';
import { openSqliteStore } from '../server/collab/sqliteStore';
import type { CollabStore } from '../server/collab/store';
import { type ProjectSeed, SCHEMA, projectTitle, renameProject } from '../src/collab/model';
import { writeAnswer, writeCommit, writeCredential, writeLetGo } from '../src/collab/protocol';
import { seedData, until } from './collab';
import { memoryEngine } from './pictureEngine';

let data: string;
let seed: ProjectSeed;
let token: string;
let store: CollabStore;
let server: Server;
let provider: HocuspocusProvider;
let heard: string[];

beforeEach(async () => {
  ({ data, seed, token } = seedData());
  store = openSqliteStore(join(data, 'keito-collab.sqlite'));
  server = collabServer(store, { port: 0, address: '127.0.0.1', pictures: pictureStore(memoryEngine(), { perProject: Infinity }), keepUnusedMs: 86_400_000 });
  await server.listen();
  provider = new HocuspocusProvider({ url: `ws://127.0.0.1:${server.address.port}`, name: seed.id, token: writeCredential({ token, schema: SCHEMA }) });
  await new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  heard = [];
  provider.on('stateless', ({ payload }: { payload: string }) => heard.push(payload));
});

afterEach(async () => {
  provider.destroy();
  await server.destroy();
  store.close();
  rmSync(data, { recursive: true, force: true });
});

/** The edit that renames the project as stored to `title`, as a client sends it. */
function renaming(title: string): Uint8Array {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, store.load(seed.id)!);
  const before = Y.encodeStateVector(ydoc);
  renameProject(ydoc, title, null);
  return Y.encodeStateAsUpdate(ydoc, before);
}

function storedTitle(): string {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, store.load(seed.id)!);
  return projectTitle(ydoc);
}

function uncompactedEdits(): number {
  const db = new DatabaseSync(join(data, 'keito-collab.sqlite'), { readOnly: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM updates WHERE project = ?').get(seed.id)!.n);
  } finally {
    db.close();
  }
}

describe('the collaboration server over its store', () => {
  it('answers an edit sent twice as saved both times, and stores it once', async () => {
    const commit = vi.spyOn(store, 'commit');
    vi.spyOn(store, 'compact').mockImplementation(() => {});
    const sent = writeCommit('op-1', renaming('A'));
    provider.sendStateless(sent);
    provider.sendStateless(sent);
    const saved = writeAnswer({ type: 'saved', op: 'op-1' });
    await until(() => heard.filter((payload) => payload === saved).length === 2, 5_000, 'both answers');
    expect(commit.mock.results.map((result) => result.value)).toEqual(['stored', 'known']);
    expect(uncompactedEdits()).toBe(1);
    expect(storedTitle()).toBe('A');
  });

  it('stores no edit of a deleted project, and lets go of the client that sends one', async () => {
    const edit = renaming('A');
    store.deleteProject(seed.id);
    provider.sendStateless(writeCommit('op-1', edit));
    await until(() => heard.includes(writeLetGo('deleted')), 5_000, 'the client to be let go');
    await until(() => (server.hocuspocus.documents.get(seed.id)?.getConnectionsCount() ?? 0) === 0, 5_000, 'its connection to be closed');
    expect(store.commit(seed.id, 'op-2', edit)).toBe('deleted');
    expect(heard).not.toContain(writeAnswer({ type: 'saved', op: 'op-1' }));
    expect(storedTitle()).toBe('共有テスト');
  });
});

describe('the states YAML is edited from', () => {
  it('are the last 50 read of a board, one read again counted once, and the history holds none of them', () => {
    const drawing = (text: string) => ({ version: 1 as const, id: seed.board.id, meta: { title: text, project: '' }, nodes: [], edges: [] });
    const [first, second] = ['1', '2'].map((text) => store.keepYamlBase(seed.id, drawing(text)));
    for (let i = 3; i <= 50; i++) store.keepYamlBase(seed.id, drawing(String(i)));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
    try {
      expect(store.keepYamlBase(seed.id, drawing('1'))).toBe(first);
      store.keepYamlBase(seed.id, drawing('51'));
    } finally {
      vi.useRealTimers();
    }
    expect(store.yamlBase(seed.id, seed.board.id, first)).toEqual(drawing('1'));
    expect(store.yamlBase(seed.id, seed.board.id, second)).toBe('expired-base');
    expect(store.revisions(seed.id, seed.board.id)).toEqual([]);
  });
});
