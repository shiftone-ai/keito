import type { IncomingMessage, ServerResponse } from 'node:http';
import { SCHEMA } from '../../src/collab/model';
import { type RevisionDrawing, type RevisionFailure, type RevisionKept, type RevisionList, revisionOfPath } from '../../src/collab/revisionProtocol';
import { type Denial, authenticate, authorize } from './access';
import { CORS, answerPreflight, bodyOf, secretOf } from './request';
import type { RevisionKeeper } from './revisionKeeper';
import type { CollabStore } from './store';

const MAX_NAME_BYTES = 4096;

const STATUS: Record<RevisionFailure, number> = {
  'no-access': 403,
  revoked: 403,
  deleted: 403,
  'read-only': 403,
  schema: 409,
  waiting: 409,
  missing: 404,
  malformed: 400,
  method: 405,
  failed: 503,
};

function answer(response: ServerResponse, status: number, body: RevisionList | RevisionDrawing | RevisionKept | { ok: false; reason: RevisionFailure }): void {
  response.writeHead(status, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}
const refuse = (response: ServerResponse, reason: RevisionFailure): void => answer(response, STATUS[reason], { ok: false, reason });

function nameIn(body: Uint8Array): string | null {
  try {
    const name = (JSON.parse(Buffer.from(body).toString('utf8')) as { name?: unknown } | null)?.name;
    return (typeof name === 'string' && name.trim()) || null;
  } catch {
    return null;
  }
}

/**
 * The history of the shared projects' boards over HTTP, on the collaboration server's own port (see
 * revisionAddress), with `Authorization: Bearer <invite secret>`: an invite that may see the project
 * lists and fetches its states, one that may change it keeps the board as it is under a name. The
 * server reads what it keeps from its own store: a client sends the name alone. Resolves to whether
 * the request was one of these (and so answered).
 */
export function revisionRoutes(store: CollabStore, keeper: RevisionKeeper) {
  async function keepNamed(request: IncomingMessage, response: ServerResponse, project: string, board: string): Promise<void> {
    const body = await bodyOf(request, MAX_NAME_BYTES);
    if (!body) {
      refuse(response, 'malformed');
      return void request.destroy();
    }
    const name = nameIn(body);
    if (!name) return refuse(response, 'malformed');
    const kept = keeper.name(project, board, name, (): Denial | null => {
      const access = authorize(store, authenticate(store, secretOf(request)), project, 'edit');
      return access.ok ? null : access.denial;
    });
    if (typeof kept === 'string') refuse(response, kept);
    else answer(response, 200, { ok: true, revision: kept });
  }

  function read(response: ServerResponse, project: string, board: string, id: string | null): void {
    if (id === null) return answer(response, 200, { ok: true, revisions: store.revisions(project, board) });
    const drawing = store.revision(project, board, id);
    if (drawing) answer(response, 200, { ok: true, drawing });
    else refuse(response, 'missing');
  }

  return async function route(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const asked = revisionOfPath(new URL(request.url ?? '/', 'http://revision').pathname);
    if (!asked) return false;
    const { project, board, id } = asked;
    if (request.method === 'OPTIONS') {
      answerPreflight(response, 'GET, POST');
      return true;
    }
    const naming = request.method === 'POST' && id === null;
    try {
      const access = authorize(store, authenticate(store, secretOf(request)), project, naming ? 'edit' : 'view');
      if (!access.ok) {
        console.warn(`[keito-collab] ${JSON.stringify(project)}: history refused (${access.denial})`);
        refuse(response, access.denial);
      } else if (!naming && request.method !== 'GET') refuse(response, 'method');
      else if (store.projectSchema(project) !== SCHEMA) refuse(response, 'schema');
      else if (naming) await keepNamed(request, response, project, board);
      else read(response, project, board, id);
    } catch (e) {
      console.error(`[keito-collab] ${project}: history not ${naming ? 'stored' : 'read'}: ${e instanceof Error ? e.message : String(e)}`);
      if (!response.headersSent) refuse(response, 'failed');
      else response.destroy();
    }
    return true;
  };
}
