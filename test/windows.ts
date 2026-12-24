import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import type { Backend } from '../src/platform/storage';
import type { DeviceNode, Doc } from '../src/model/types';
import { blank } from './helpers';
import { stubPage, versionedDisk } from './page';

export const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
export const device = (id: string, p: Partial<DeviceNode> = {}): DeviceNode => ({ id, type: 'device', x: 0, y: 0, w: 160, h: 0, text: 'old', ip: 'old', maker: '', model: '', category: '', note: '', ports: [], ...p });
/** The device `n1` every board of the tests shares. */
export const shared = (p: Partial<DeviceNode> = {}): DeviceNode => device('n1', { shared: 'pc', sharedAt: 1, ...p });
export const board = (id: string, nodes: Doc['nodes'] = [shared()], project = 'P'): Doc => ({ ...blank(id), meta: { title: id, project }, nodes });
export const at = (doc: Doc, id: string) => doc.nodes.find((n) => n.id === id) as DeviceNode | undefined;
export const pc = (doc: Doc) => at(doc, 'n1');

/** The editor over a folder of boards, in one window or more. Gives `start`: the folder, with a window on the first of its boards. */
export function editorWindows() {
  let page: ReturnType<typeof stubPage>;
  const open: { dispose(): void }[] = [];
  beforeAll(() => void (page = stubPage()));
  afterEach(() => {
    open.splice(0).forEach((s) => s.dispose());
    vi.restoreAllMocks();
  });
  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  return async function start(...boards: Doc[]) {
    const { createEditSession } = await import('../src/model/store');
    const { backend, box, another } = versionedDisk(boards);
    const windowOn = async (id: string, on: Backend = another()) => {
      const session = createEditSession({ page: true, device: null, pictures: null });
      open.push(session);
      page.storage.set('keito:current', id);
      await session.boot(on);
      await wait(500);
      return session.useStore.getState;
    };
    const file = (id: string) => box.kept.get(id)!.doc;
    /** Write a board as the command line would, on the version the file has now. */
    const elsewhere = (id: string, change: (d: Doc) => Doc) => {
      const { doc, serial } = box.kept.get(id)!;
      box.kept.set(id, { doc: change(doc), serial: serial + 1 });
      box.notify({ id, serial: serial + 1 });
    };
    /** Close the window as the browser does; whether it asks first. */
    const closing = () => {
      const preventDefault = vi.fn();
      page.listeners.beforeunload({ preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
    return { box, backend, file, elsewhere, closing, windowOn, s: await windowOn(boards[0].id, backend), names: (...ids: string[]) => ids.map((id) => pc(file(id))?.text) };
  };
}
