import type { IncomingMessage, ServerResponse } from 'node:http';
import { SCHEMA } from '../../src/collab/model';
import { type StartAnswer, type StartFailure, startOfPath } from '../../src/collab/startProtocol';
import { StartRefusal, readStart, startState } from '../../src/collab/startState';
import { type Denial, authenticate, authorize } from './access';
import type { PictureStore } from './pictureStore';
import { CORS, answerPreflight, bodyOf, secretOf } from './request';
import type { CollabStore } from './store';
import { picturesIn } from './usedPictures';

const MAX_START_BYTES = 64 * 1024 * 1024;

const STATUS: Record<StartFailure, number> = {
  'no-access': 403,
  revoked: 403,
  deleted: 403,
  'read-only': 403,
  schema: 409,
  waiting: 409,
  started: 409,
  pictures: 409,
  malformed: 400,
  method: 405,
  unheld: 422,
  'hosts-differ': 422,
  failed: 503,
};

function answer(response: ServerResponse, status: number, body: StartAnswer): void {
  response.writeHead(status, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}
const refuse = (response: ServerResponse, reason: StartFailure, at?: string): void => answer(response, STATUS[reason], { ok: false, reason, ...(at ? { at } : {}) });

/**
 * Starting a prepared project over HTTP, on the collaboration server's own port, with
 * `Authorization: Bearer <editor's invite secret>` (see startProtocol.ts). The project is written
 * whole, in one transaction with the check that it was not started before, and only with every picture
 * it refers to kept. Resolves to whether the request was one of these (and so answered).
 */
export function startRoutes(store: CollabStore, pictures: PictureStore) {
  async function start(request: IncomingMessage, response: ServerResponse, project: string, denial: () => Denial | null): Promise<void> {
    const body = await bodyOf(request, MAX_START_BYTES);
    if (!body) {
      refuse(response, 'malformed');
      return void request.destroy();
    }
    const text = Buffer.from(body).toString('utf8');
    let sent: { schema?: unknown } | null;
    try {
      sent = JSON.parse(text);
    } catch {
      return refuse(response, 'malformed');
    }
    if (sent?.schema !== SCHEMA) return refuse(response, 'schema');
    const outcome = await pictures.withKept(project, (kept) =>
      store.startProject(
        project,
        text,
        () => {
          const given = readStart(sent);
          if ([...picturesIn(given.boards)].some((name) => !kept.has(name))) throw new StartRefusal('pictures');
          return startState(project, given);
        },
        denial,
      ),
    );
    if (outcome !== 'stored' && outcome !== 'known') {
      console.warn(`[keito-collab] ${project}: start refused (${outcome})`);
      return refuse(response, outcome);
    }
    answer(response, 200, { ok: true });
  }

  return async function route(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const project = startOfPath(new URL(request.url ?? '/', 'http://project').pathname);
    if (!project) return false;
    if (request.method === 'OPTIONS') {
      answerPreflight(response, 'POST');
      return true;
    }
    const denial = (): Denial | null => {
      const access = authorize(store, authenticate(store, secretOf(request)), project, 'bring');
      return access.ok ? null : access.denial;
    };
    try {
      const denied = denial();
      if (denied) {
        console.warn(`[keito-collab] ${project}: start refused (${denied})`);
        refuse(response, denied);
      } else if (request.method !== 'POST') refuse(response, 'method');
      else await start(request, response, project, denial);
    } catch (e) {
      if (e instanceof StartRefusal) {
        console.warn(`[keito-collab] ${project}: start refused (${e.reason})`);
        refuse(response, e.reason, e.at);
      } else {
        console.error(`[keito-collab] ${project}: not started: ${e instanceof Error ? e.message : String(e)}`);
        if (!response.headersSent) refuse(response, 'failed');
        else response.destroy();
      }
    }
    return true;
  };
}
