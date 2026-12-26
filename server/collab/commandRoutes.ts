import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Document, Hocuspocus } from '@hocuspocus/server';
import * as Y from 'yjs';
import { writeBoardYaml } from '../../src/collab/boardYaml';
import { boardList } from '../../src/collab/boards';
import { type Command, CommandRefusal, addedId, readCommand, writeCommand } from '../../src/collab/commands';
import { SCHEMA, boardDoc, projectTitle } from '../../src/collab/model';
import { type CommandAnswer, type CommandFailure, type ProjectAnswer, type YamlAnswer, projectOfPath, yamlOfPath } from '../../src/collab/commandProtocol';
import type { RefusalDetail } from '../../src/collab/commandRefusal';
import { type Denial, type Need, authenticate, authorize } from './access';
import { bodyOf, secretOf } from './request';
import type { CollabStore } from './store';

const MAX_COMMAND_BYTES = 1024 * 1024;
const OP = /^[A-Za-z0-9_.-]{1,100}$/;

const STATUS: Record<CommandFailure, number> = {
  'no-access': 403,
  revoked: 403,
  deleted: 403,
  'read-only': 403,
  schema: 409,
  mismatch: 409,
  missing: 404,
  malformed: 400,
  required: 400,
  unsupported: 422,
  invalid: 422,
  'no-base': 400,
  'unknown-base': 404,
  'expired-base': 410,
  conflict: 409,
  failed: 503,
};

function answer(response: ServerResponse, status: number, body: CommandAnswer | ProjectAnswer | YamlAnswer): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}
const refuse = (response: ServerResponse, reason: CommandFailure, at?: string, more?: RefusalDetail): void => answer(response, STATUS[reason], { ok: false, reason, ...(at ? { at } : {}), ...more });

const withKeysSorted = (command: unknown): string =>
  JSON.stringify(command, (_, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

function repeatableUuid(project: string, op: string): string {
  const b = createHash('sha256').update(JSON.stringify([project, op])).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function editOnCopy(document: Y.Doc, command: Command, uuid: string): Uint8Array {
  const draft = new Y.Doc();
  try {
    let edit = Y.encodeStateAsUpdate(draft);
    Y.applyUpdate(draft, Y.encodeStateAsUpdate(document));
    draft.on('update', (update: Uint8Array) => (edit = update));
    draft.transact(() => writeCommand(draft, command, uuid));
    return edit;
  } finally {
    draft.destroy();
  }
}

/**
 * The shared projects as the command line reads and edits them, over HTTP on the collaboration
 * server's own port, with `Authorization: Bearer <invite secret>`: GET `…/projects/<project>` for its
 * boards, GET `…/projects/<project>/boards/<board>/yaml` for a board as YAML that names the state it is
 * of, POST `…/projects/<project>/commands` with `{ op, command }` to edit it. A command is
 * answered `saved` once its edit is stored, and one sent again under its op id is answered so again
 * without being stored twice. Resolves to whether the request was one of these (and so answered).
 */
export function commandRoutes(store: CollabStore, hocuspocus: () => Hocuspocus) {
  const accessOf = (request: IncomingMessage, project: string, need: Need) => authorize(store, authenticate(store, secretOf(request)), project, need);

  function read(response: ServerResponse, project: string, role: ProjectAnswer['role'], board?: string): void {
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, store.load(project)!);
      if (board === undefined) return answer(response, 200, { ok: true, project, title: projectTitle(ydoc), role, boards: boardList(ydoc).flatMap((b) => boardDoc(ydoc, b.id) ?? []) });
      const drawing = boardDoc(ydoc, board);
      if (!drawing) return refuse(response, 'missing', 'board');
      const base = store.keepYamlBase(project, drawing);
      answer(response, 200, { ok: true, board, base, yaml: writeBoardYaml(drawing, base) });
    } finally {
      ydoc.destroy();
    }
  }

  async function onOpenDocument<T>(project: string, edit: (document: Document) => T): Promise<T> {
    for (;;) {
      const connection = await hocuspocus().openDirectConnection(project);
      const { document } = connection;
      try {
        if (document && hocuspocus().documents.get(project) === document) return edit(document);
      } finally {
        connection.disconnect({ unloadImmediately: false }).catch((e: unknown) => console.error(`[keito-collab] ${project}: ${e instanceof Error ? e.message : String(e)}`));
      }
    }
  }

  async function edit(request: IncomingMessage, response: ServerResponse, project: string): Promise<void> {
    const body = await bodyOf(request, MAX_COMMAND_BYTES);
    if (!body) {
      refuse(response, 'malformed', 'command');
      return void request.destroy();
    }
    let sent: { op?: unknown; command?: unknown } | null;
    try {
      sent = JSON.parse(Buffer.from(body).toString('utf8'));
    } catch {
      return refuse(response, 'malformed', 'command');
    }
    const op = sent?.op;
    if (typeof op !== 'string' || !OP.test(op)) return refuse(response, 'malformed', 'op');
    const command = readCommand(sent?.command, (board, base) => store.yamlBase(project, board, base));
    const uuid = repeatableUuid(project, op);
    const outcome = await onOpenDocument(project, (document) => {
      let update: Uint8Array | null = null;
      const denial = (): Denial | null => {
        const access = accessOf(request, project, 'edit');
        return access.ok ? null : access.denial;
      };
      const stored = store.command(project, op, withKeysSorted(sent?.command), () => (update = editOnCopy(document, command, uuid)), denial);
      if (stored === 'stored' && update) Y.applyUpdate(document, update, { source: 'local' });
      return stored;
    });
    if (outcome !== 'stored' && outcome !== 'known') {
      console.warn(`[keito-collab] ${project}: command ${op} refused (${outcome})`);
      return refuse(response, outcome);
    }
    const added = addedId(command, uuid);
    answer(response, 200, { ok: true, status: 'saved', op, ...(added ? { added } : {}) });
  }

  return async function route(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const path = new URL(request.url ?? '/', 'http://project').pathname;
    const yaml = yamlOfPath(path);
    const asked = yaml ? { ...yaml, commands: false } : projectOfPath(path);
    if (!asked) return false;
    const { project, commands } = asked;
    try {
      const access = accessOf(request, project, commands ? 'edit' : 'view');
      if (!access.ok) {
        console.warn(`[keito-collab] ${JSON.stringify(project)}: ${commands ? 'command' : 'read'} refused (${access.denial})`);
        refuse(response, access.denial);
      } else if (request.method !== (commands ? 'POST' : 'GET')) refuse(response, 'unsupported', 'method');
      else if (store.projectSchema(project) !== SCHEMA) refuse(response, 'schema');
      else if (commands) await edit(request, response, project);
      else read(response, project, access.role, yaml?.board);
    } catch (e) {
      if (e instanceof CommandRefusal) refuse(response, e.reason, e.at, e.more);
      else {
        console.error(`[keito-collab] ${project}: ${commands ? 'command not stored' : 'project not read'}: ${e instanceof Error ? e.message : String(e)}`);
        if (!response.headersSent) refuse(response, 'failed');
        else response.destroy();
      }
    }
    return true;
  };
}
