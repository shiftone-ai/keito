import type { Doc, Revision } from '../model/types';
import { type Refusal, httpAddress } from './protocol';

/** Why the server does not give or keep a state of a board's history: a denial of the invite, or `missing` (no such board or state), `malformed` (no name to keep it under), `failed` (nothing could be read or stored). */
export type RevisionFailure = Refusal | 'read-only' | 'missing' | 'malformed' | 'method' | 'failed';

/** Why the server does not restore a board to a state of its history (see protocol.ts): as above, or `changed`, the board, or what would become of it, is no longer what the user was shown. */
export type RestoreFailure = RevisionFailure | 'changed';

export type RevisionList = { ok: true; revisions: Revision[] };
export type RevisionDrawing = { ok: true; drawing: Doc };
export type RevisionKept = { ok: true; revision: Revision };

/** Where a board's history is listed (GET) and the board as it is kept under a name (POST `{ name }`), or, with `id`, where one state of it is fetched (GET). */
export const revisionAddress = (server: string, project: string, board: string, id?: string): string => httpAddress(server, 'projects', project, 'boards', board, 'revisions', ...(id === undefined ? [] : [id]));

/** The board, and the state of it if one, a request asks for (see revisionAddress); null for any other path. */
export function revisionOfPath(path: string): { project: string; board: string; id: string | null } | null {
  const m = /\/projects\/([^/]+)\/boards\/([^/]+)\/revisions(?:\/([^/]+))?$/.exec(path);
  if (!m) return null;
  try {
    return { project: decodeURIComponent(m[1]), board: decodeURIComponent(m[2]), id: m[3] === undefined ? null : decodeURIComponent(m[3]) };
  } catch {
    return null;
  }
}
