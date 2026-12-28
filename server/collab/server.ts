import { type Connection, type Document, type Hocuspocus, Server } from '@hocuspocus/server';
import { messageYjsSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { type Answer, type LetGo, type RestoreAnswer, type RestoreAsked, type Role, readCommit, readCredential, readRestore, writeAccess, writeAnswer, writeArrival, writeLetGo, writeRestoreAnswer, writeRevised } from '../../src/collab/protocol';
import type { RestoreFailure } from '../../src/collab/revisionProtocol';
import { type Denial, authenticate, authorize } from './access';
import { commandRoutes } from './commandRoutes';
import { pictureRoutes } from './pictureRoutes';
import type { PictureStore } from './pictureStore';
import { pictureSweep } from './pictureSweep';
import { revisionKeeper } from './revisionKeeper';
import { revisionRoutes } from './revisionRoutes';
import { startRoutes } from './startRoutes';
import type { CollabStore } from './store';

/**
 * A refusal the provider receives as the reason of its authenticationFailed event. Its message is
 * left empty: Hocuspocus logs a hook's error with its stack whenever it has one.
 */
function refusal(documentName: string, reason: Denial | 'schema' | 'not-initialized'): Error & { reason: string } {
  console.warn(`[keito-collab] ${documentName}: connection refused (${reason})`);
  return Object.assign(new Error(), { reason });
}

/** What a connection was let in by (see onAuthenticate): the invite, checked again on each commit and every WATCH_MS, and its role. */
interface Admitted {
  invite: string;
  role: Role;
}
const admitted = (connection: Connection): Admitted => connection.context as Admitted;

/** How often the open projects are looked up for a delete or a revoke made by another process (the administration commands). */
const WATCH_MS = 1_000;

/** Why a client is let go for a denial of its access ('read-only' is no reason to let one go). */
// A grant is never taken out of the store: what else ends one's access is its revoke.
const letGoFor = (denial: Denial): LetGo => (denial === 'deleted' ? 'deleted' : 'revoked');

/** Tell a client why it is let go, and close its connection. */
function letGo(connection: Connection, why: LetGo): void {
  console.warn(`[keito-collab] ${connection.document.name}: ${why}, client of invite ${admitted(connection).invite} let go`);
  connection.sendStateless(writeLetGo(why));
  connection.close();
}

/**
 * Let go of every client of an open project whose invite no longer lets it see the project (revoked,
 * or the project deleted by another process), looked up every WATCH_MS. Returns what stops the watch.
 */
function watchAccess(hocuspocus: Hocuspocus, store: CollabStore): () => void {
  const timer = setInterval(() => {
    for (const document of hocuspocus.documents.values()) {
      for (const connection of document.getConnections()) {
        const access = authorize(store, admitted(connection).invite, document.name, 'view');
        if (!access.ok) letGo(connection, letGoFor(access.denial));
      }
    }
  }, WATCH_MS);
  return () => clearInterval(timer);
}

/**
 * The collaboration server: Hocuspocus over the store. A connection is let in to one project by an
 * invite for that project (the project id alone is not enough; see access.ts), only while the invite
 * is not revoked and the project not deleted, and only a client of the project's schema. Edits reach
 * the project only as commits of an editor (see src/collab/protocol.ts), answered once stored. A
 * client whose invite is revoked, or whose project is deleted, while connected is let go (see
 * watchAccess). The command line reads projects and edits them by commands over HTTP on the same port
 * (see commandRoutes.ts). The projects' pictures are sent and fetched there too (see
 * pictureRoutes.ts), kept in `pictures`; the clients of a project are told of each new one. A picture
 * no board has used for `keepUnusedMs` is taken off (see pictureSweep.ts). The server takes the
 * boards' history itself, once a board's editing has paused for `settleMs` (see revisionKeeper.ts),
 * and gives it over HTTP (see revisionRoutes.ts); the clients of a project are told of each change of
 * it. An editor's client has a board restored from it on its connection, as it commits its edits.
 * A project prepared to be started from the boards of someone's machine is started over HTTP too,
 * once (see startRoutes.ts).
 */
export function collabServer(store: CollabStore, options: { port: number; address?: string; pictures: PictureStore; keepUnusedMs: number; settleMs?: number }): Server {
  let unwatch = (): void => {};
  let unsweep = (): void => {};
  const sweep = pictureSweep(store, options.pictures, options.keepUnusedMs);
  const answerPictures = pictureRoutes(store, options.pictures, (project, name) => server.hocuspocus.documents.get(project)?.broadcastStateless(writeArrival(name)));
  const keeper = revisionKeeper(store, (project, board) => server.hocuspocus.documents.get(project)?.broadcastStateless(writeRevised(board)), options.settleMs);
  const answerRevisions = revisionRoutes(store, keeper);
  const answerCommands = commandRoutes(store, () => server.hocuspocus);
  const answerStart = startRoutes(store, options.pictures);

  function editDenial(connection: Connection): Denial | null {
    const access = authorize(store, admitted(connection).invite, connection.document.name, 'edit');
    return access.ok ? null : access.denial;
  }

  function turnAway(connection: Connection, denial: Exclude<Denial, 'read-only'>): void {
    if (denial === 'deleted') connection.document.getConnections().forEach((c) => letGo(c, 'deleted'));
    else letGo(connection, letGoFor(denial));
  }

  function restore(connection: Connection, document: Document, asked: RestoreAsked): void {
    const answer = (a: RestoreAnswer): void => connection.sendStateless(writeRestoreAnswer(a));
    const refuse = (reason: RestoreFailure): void => answer({ type: 'unrestored', ask: asked.ask, reason });
    let outcome;
    try {
      outcome = keeper.restore(document.name, document, asked, () => editDenial(connection));
    } catch (e) {
      console.error(`[keito-collab] ${document.name}: board ${asked.board} not restored: ${e instanceof Error ? e.message : String(e)}`);
      return refuse('failed');
    }
    if (outcome === 'read-only' || outcome === 'missing' || outcome === 'changed') return refuse(outcome);
    if (typeof outcome === 'string') return turnAway(connection, outcome);
    document.flush();
    answer({ type: 'restored', ask: asked.ask, update: outcome });
    Y.applyUpdate(document, outcome, { source: 'local' });
  }

  const server: Server = new Server({
    port: options.port,
    address: options.address,
    quiet: true,
    // The process stops on SIGINT/SIGTERM after storing what it holds (see cli.ts).
    stopOnSignals: false,

    async onAuthenticate({ token, documentName, connectionConfig }): Promise<Admitted> {
      const credential = readCredential(token);
      const access = authorize(store, credential && authenticate(store, credential.token), documentName, 'view');
      if (!access.ok) throw refusal(documentName, access.denial);
      if (credential?.schema !== store.projectSchema(documentName)) throw refusal(documentName, 'schema');
      // Read-only for Yjs's own sync: an edit it carried would be in the project before it is stored.
      connectionConfig.readOnly = true;
      return { invite: access.invite, role: access.role };
    },

    async beforeSync({ connection, type }) {
      // Ahead of the answer to the client's sync: it knows what it may do by the time it has the project.
      if (type === messageYjsSyncStep1) connection.sendStateless(writeAccess(admitted(connection).role));
    },

    async beforeHandleAwareness({ connection, document, states }) {
      // Hocuspocus ties a client to its connection only when it first hears of it: a page back on a
      // new connection would stay on the others' screens once that connection closes.
      if (connection) for (const client of states.keys()) document.getClients(connection).add(client);
    },

    async onLoadDocument({ documentName }) {
      const state = store.load(documentName);
      if (!state) throw refusal(documentName, 'not-initialized');
      return state;
    },

    async afterLoadDocument({ documentName, document }) {
      keeper.follow(documentName, document);
    },

    async onStateless({ connection, document, documentName, payload }) {
      const asked = readRestore(payload);
      if (asked) return restore(connection, document, asked);
      const commit = readCommit(payload);
      if (!commit) return;
      const answer = (a: Answer): void => connection.sendStateless(writeAnswer(a));
      const probe = new Y.Doc();
      try {
        // Read on a document of its own, not the project's: the project's takes only what is stored.
        Y.applyUpdate(probe, commit.update);
      } catch {
        return answer({ type: 'refused', op: commit.op, reason: 'malformed' });
      } finally {
        probe.destroy();
      }
      let stored;
      try {
        // Checked as the edit is stored, not as the client was let in: an invite revoked since lets nothing more in.
        stored = store.commit(documentName, commit.op, commit.update, () => editDenial(connection));
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        console.error(`[keito-collab] ${documentName}: edit ${commit.op} not stored: ${reason}`);
        return answer({ type: 'failed', op: commit.op, reason });
      }
      if (stored === 'read-only' || stored === 'mismatch') return answer({ type: 'refused', op: commit.op, reason: stored });
      if (stored !== 'stored' && stored !== 'known') return turnAway(connection, stored);
      // Not applied before it is stored: another editor would see it, and an edit made over it
      // would be stored without it, which the project could not take in after a restart.
      Y.applyUpdate(document, commit.update, { source: 'local' });
      answer({ type: 'saved', op: commit.op });
    },

    async onStoreDocument({ documentName, document }) {
      store.compact(documentName, Y.encodeStateAsUpdate(document));
    },

    async onListen() {
      unwatch = watchAccess(server.hocuspocus, store);
      unsweep = sweep.start();
    },

    async onRequest({ request, response }) {
      // Rejected with nothing once answered: Hocuspocus answers every request it is handed back with a welcome.
      if ((await answerPictures(request, response)) || (await answerRevisions(request, response)) || (await answerCommands(request, response)) || (await answerStart(request, response))) throw null;
    },

    async onDestroy() {
      unwatch();
      unsweep();
      keeper.stop();
    },
  });
  return server;
}
