import { fitLegends } from '../model/legend';
import type { Doc, Revision } from '../model/types';
import type { SharedJoin } from './client';
import { refusalOf, refusalText } from './refusals';
import { type RevisionDrawing, type RevisionKept, type RevisionList, revisionAddress } from './revisionProtocol';

/** The history of a board of the project as this page last heard of it, and why it could not be read, if it could not. */
export interface BoardRevisions {
  list: Revision[];
  failure: string | null;
}

const NONE: BoardRevisions = { list: [], failure: null };

const FAILURES: Record<string, string> = {
  missing: 'このボードは共同編集先にありません',
  malformed: '名前が空か、長すぎます',
  failed: '共同編集先で履歴を読み書きできませんでした',
};

/** What the server answered; rejects, in words for the user, when it turned the request away or was not reached. */
async function ask<T>(address: string, init: RequestInit): Promise<T> {
  const res = await fetch(address, init).catch(() => {
    throw new Error('共同編集先に接続できません');
  });
  const body = (await res.json().catch(() => null)) as (T & { reason?: unknown }) | null;
  if (res.ok && body) return body;
  if (typeof body?.reason !== 'string') throw new Error(`サーバーの応答 ${res.status}`);
  throw Object.assign(new Error(FAILURES[body.reason] ?? refusalText(refusalOf(body.reason))), { reason: body.reason });
}

/**
 * The history of the shared project `join`'s boards, which the server takes and keeps (see
 * server/collab/revisionKeeper.ts), as this page reads it: that of the board on screen (`watch`).
 * `notify` is called when it changes.
 */
export function projectRevisions(join: SharedJoin, notify: () => void) {
  const headers = { Authorization: `Bearer ${join.token}` };
  const address = (board: string, id?: string): string => revisionAddress(join.server, join.project, board, id);
  let watched = '';
  let shown = NONE;
  let latest = 0;

  async function read(): Promise<void> {
    if (!watched) return;
    const request = ++latest;
    let next: BoardRevisions;
    try {
      next = { list: (await ask<RevisionList>(address(watched), { headers })).revisions, failure: null };
    } catch (e) {
      next = { list: shown.list, failure: (e as Error).message };
    }
    if (request !== latest) return;
    shown = next;
    notify();
  }

  return {
    /** Read the history of `board` from now on ('' for none). */
    watch(board: string): void {
      watched = board;
      latest++;
      shown = NONE;
      void read();
    },
    /** The history of the board watched. */
    shown: (): BoardRevisions => shown,
    /** The history of `board` has changed; without one, any may have while this page was not connected. */
    changed(board = watched): void {
      if (board === watched) void read();
    },
    /** One state of the board watched, as it was shown; null for one no longer kept. */
    async load(id: string): Promise<Doc | null> {
      try {
        return fitLegends((await ask<RevisionDrawing>(address(watched, id), { headers })).drawing);
      } catch (e) {
        if ((e as { reason?: string }).reason === 'missing') return null;
        throw e;
      }
    },
    /** Have the server keep `board` as it stands there under a name. */
    async keep(board: string, name: string): Promise<void> {
      await ask<RevisionKept>(address(board), { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    },
    close(): void {
      watched = '';
      latest++;
    },
  };
}
