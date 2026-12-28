import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as Y from 'yjs';
import type { LostBase } from '../../src/collab/commandRefusal';
import { type ProjectSeed, SCHEMA, seedProject } from '../../src/collab/model';
import type { Role } from '../../src/collab/protocol';
import type { Doc, Revision } from '../../src/model/types';
import { picturesIn } from './usedPictures';
import type { CollabStore, KeptState } from './store';

const digest = (of: string | Uint8Array): string => createHash('sha256').update(of).digest('hex');
/** What a project prepared and not started yet has for its schema and for when it was initialized: a server of a version before there were any turns every client away from it. */
const WAITING = { schema: 0, initializedAt: '' };
/** The op a project was started by: no client's op, nor a command's, has a colon in it. */
const START_OP = 'project:start';
const YAML_BASE_MS = 7 * 86_400_000;
const YAML_BASES_PER_BOARD = 50;
const yamlToken = (project: string, board: string, id: string): string => `${id}.${digest(JSON.stringify([project, board, id])).slice(0, 16)}`;
const roleOf = (stored: unknown): Role => (stored === 'viewer' ? 'viewer' : 'editor');

/**
 * The collaboration server's store in one SQLite file. A project's Yjs state is the binary as last
 * compacted plus the edits stored since. The op id each edit was committed with is kept with the
 * digest of the edit. A deleted project is marked `deleted_at`, a revoked grant `revoked_at`, and a
 * picture found to be used by no board has a row with when it was found so, `found_at`. A state in a
 * board's history keeps its drawing as JSON, and the names of the pictures the drawing refers to. A state YAML
 * is edited from keeps its drawing as JSON apart from the history: reading a board adds nothing to it.
 */
export function openSqliteStore(file: string): CollabStore {
  // A write the server waits on is answered within the timeout or fails: the server answers the
  // client `failed`, and the client sends it again.
  const db = new DatabaseSync(file, { timeout: 250 });
  // FULL: an edit answered `saved` survives a power cut, not only a crash of the server.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      schema INTEGER NOT NULL,
      initialized_at TEXT NOT NULL,
      state BLOB NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS updates (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL REFERENCES projects(id),
      data BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ops (
      project TEXT NOT NULL REFERENCES projects(id),
      op TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      digest TEXT,
      PRIMARY KEY (project, op)
    );
    CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'editor',
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS unused_pictures (
      project TEXT NOT NULL REFERENCES projects(id),
      name TEXT NOT NULL,
      found_at TEXT NOT NULL,
      PRIMARY KEY (project, name)
    );
    CREATE TABLE IF NOT EXISTS revisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL REFERENCES projects(id),
      board TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE,
      taken_at TEXT NOT NULL,
      name TEXT,
      summary TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      drawing TEXT NOT NULL,
      pictures TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS revisions_of_board ON revisions (project, board, seq);
    CREATE TABLE IF NOT EXISTS yaml_bases (
      token TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      board TEXT NOT NULL,
      read_at TEXT NOT NULL,
      digest TEXT NOT NULL,
      drawing TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS yaml_bases_of_board ON yaml_bases (project, board, read_at);
  `);

  // CREATE TABLE IF NOT EXISTS leaves a table made before a column was added without it.
  const addColumn = (table: string, column: string, type: string): void => {
    if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  addColumn('projects', 'deleted_at', 'TEXT');
  // Grants made before there were viewers were editors'.
  addColumn('grants', 'role', "TEXT NOT NULL DEFAULT 'editor'");
  addColumn('grants', 'revoked_at', 'TEXT');
  // Left null for the ops stored before there were digests: what they stored is not known (see commit).
  addColumn('ops', 'digest', 'TEXT');

  function inTransaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const oldestYamlBase = (): string => new Date(Date.now() - YAML_BASE_MS).toISOString();
  const now = (): string => new Date().toISOString();
  const isDeleted = (id: string): boolean => !!sql.deletedAt.get(id)?.deleted_at;
  const isWaiting = (id: string): boolean => sql.initializedAt.get(id)?.initialized_at === WAITING.initializedAt;
  const sql = {
    addProject: db.prepare('INSERT INTO projects (id, schema, initialized_at, state) VALUES (?, ?, ?, ?)'),
    initializedAt: db.prepare('SELECT initialized_at FROM projects WHERE id = ?'),
    start: db.prepare('UPDATE projects SET schema = ?, initialized_at = ?, state = ? WHERE id = ?'),
    addGrant: db.prepare('INSERT INTO grants (id, project, token_hash, created_at, role) VALUES (?, ?, ?, ?, ?)'),
    grantOf: db.prepare('SELECT id FROM grants WHERE token_hash = ?'),
    grant: db.prepare('SELECT project, role, revoked_at FROM grants WHERE id = ?'),
    grants: db.prepare('SELECT id, role, created_at, revoked_at FROM grants WHERE project = ? ORDER BY created_at, id'),
    revoke: db.prepare('UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    schema: db.prepare('SELECT schema FROM projects WHERE id = ?'),
    deletedAt: db.prepare('SELECT deleted_at FROM projects WHERE id = ?'),
    markDeleted: db.prepare('UPDATE projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL'),
    unmarkDeleted: db.prepare('UPDATE projects SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL'),
    state: db.prepare('SELECT state FROM projects WHERE id = ?'),
    edits: db.prepare('SELECT data FROM updates WHERE project = ? ORDER BY seq'),
    op: db.prepare('SELECT digest FROM ops WHERE project = ? AND op = ?'),
    addEdit: db.prepare('INSERT INTO updates (project, data) VALUES (?, ?)'),
    addOp: db.prepare('INSERT INTO ops (project, op, saved_at, digest) VALUES (?, ?, ?, ?)'),
    setDigest: db.prepare('UPDATE ops SET digest = ? WHERE project = ? AND op = ?'),
    setState: db.prepare('UPDATE projects SET state = ? WHERE id = ?'),
    dropEdits: db.prepare('DELETE FROM updates WHERE project = ?'),
    unused: db.prepare('SELECT name, found_at FROM unused_pictures WHERE project = ?'),
    markUnused: db.prepare('INSERT OR IGNORE INTO unused_pictures (project, name, found_at) VALUES (?, ?, ?)'),
    unmarkUnused: db.prepare('DELETE FROM unused_pictures WHERE project = ? AND name = ?'),
    unmarkAllUnused: db.prepare('DELETE FROM unused_pictures WHERE project = ?'),
    revisions: db.prepare('SELECT id, taken_at, name, summary, source, hash FROM revisions WHERE project = ? AND board = ? ORDER BY seq'),
    drawing: db.prepare('SELECT drawing FROM revisions WHERE project = ? AND board = ? AND id = ?'),
    addRevision: db.prepare('INSERT INTO revisions (project, board, id, taken_at, name, summary, source, hash, drawing, pictures) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    dropRevision: db.prepare('DELETE FROM revisions WHERE project = ? AND board = ? AND id = ?'),
    nameRevision: db.prepare('UPDATE revisions SET name = ? WHERE project = ? AND id = ?'),
    yamlBase: db.prepare('SELECT drawing FROM yaml_bases WHERE token = ? AND project = ? AND board = ? AND read_at >= ?'),
    yamlBaseOf: db.prepare('SELECT token FROM yaml_bases WHERE project = ? AND board = ? AND digest = ?'),
    putYamlBase: db.prepare('INSERT INTO yaml_bases (token, project, board, read_at, digest, drawing) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (token) DO UPDATE SET read_at = excluded.read_at'),
    dropOldYamlBases: db.prepare('DELETE FROM yaml_bases WHERE read_at < ?'),
    dropMoreYamlBases: db.prepare('DELETE FROM yaml_bases WHERE project = ? AND board = ? AND token NOT IN (SELECT token FROM yaml_bases WHERE project = ? AND board = ? ORDER BY read_at DESC, rowid DESC LIMIT ?)'),
    revisionPictures: db.prepare('SELECT DISTINCT value AS name FROM revisions, json_each(revisions.pictures) WHERE project = ?'),
  };

  function putState(project: string, board: string, { entry, drawing, drop }: KeptState): void {
    sql.addRevision.run(project, board, entry.id, entry.at ?? now(), entry.name ?? null, entry.summary ?? '', entry.source ?? 'auto', entry.hash ?? '', JSON.stringify(drawing), JSON.stringify([...picturesIn(drawing)]));
    drop.forEach((id) => sql.dropRevision.run(project, board, id));
  }

  return {
    initProject(input: { title: string; board: string; shape: string; kind?: Doc['kind'] }): ProjectSeed {
      const seed: ProjectSeed = {
        id: randomUUID(),
        title: input.title,
        board: { id: randomUUID(), title: input.board, kind: input.kind },
        shape: { id: randomUUID(), text: input.shape, x: 0, y: 0, w: 160, h: 80 },
      };
      const ydoc = new Y.Doc();
      seedProject(ydoc, seed);
      sql.addProject.run(seed.id, SCHEMA, now(), Y.encodeStateAsUpdate(ydoc));
      return seed;
    },

    prepareProject(): string {
      const id = randomUUID();
      sql.addProject.run(id, WAITING.schema, WAITING.initializedAt, new Uint8Array());
      return id;
    },

    isWaiting,

    startProject<R extends string>(project: string, asked: string, make: () => Uint8Array, refusal: () => R | null): 'stored' | 'known' | 'started' | 'deleted' | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        const start = digest(asked);
        if (!isWaiting(project)) return sql.op.get(project, START_OP)?.digest === start ? 'known' : 'started';
        sql.start.run(SCHEMA, now(), make(), project);
        sql.addOp.run(project, START_OP, now(), start);
        return 'stored';
      });
    },

    addGrant(project: string, role: Role = 'editor'): { id: string; token: string } {
      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      sql.addGrant.run(id, project, digest(token), now(), role);
      return { id, token };
    },

    grantOf(token: string): string | null {
      const row = sql.grantOf.get(digest(token));
      return row ? String(row.id) : null;
    },

    grant(id: string): { project: string; role: Role; revoked: boolean } | null {
      const row = sql.grant.get(id);
      return row ? { project: String(row.project), role: roleOf(row.role), revoked: !!row.revoked_at } : null;
    },

    grants(project: string): { id: string; role: Role; created: string; revoked: string | null }[] {
      return sql.grants.all(project).map((r) => ({ id: String(r.id), role: roleOf(r.role), created: String(r.created_at), revoked: r.revoked_at ? String(r.revoked_at) : null }));
    },

    revokeGrant(id: string): boolean {
      return sql.revoke.run(now(), id).changes > 0;
    },

    projectSchema(id: string): number | null {
      const row = isWaiting(id) ? undefined : sql.schema.get(id);
      return row ? Number(row.schema) : null;
    },

    isDeleted,

    deleteProject(id: string): boolean {
      return sql.markDeleted.run(now(), id).changes > 0;
    },

    restoreProject(id: string): boolean {
      return inTransaction(() => {
        if (!sql.unmarkDeleted.run(id).changes) return false;
        sql.unmarkAllUnused.run(id);
        return true;
      });
    },

    load(id: string): Uint8Array | null {
      const row = isWaiting(id) ? undefined : sql.state.get(id);
      if (!row) return null;
      const edits = sql.edits.all(id).map((r) => r.data as Uint8Array);
      return Y.mergeUpdates([row.state as Uint8Array, ...edits]);
    },

    commit<R extends string>(project: string, op: string, update: Uint8Array, refusal: () => R | null = () => null): 'stored' | 'known' | 'mismatch' | 'deleted' | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        const sent = digest(update);
        const kept = sql.op.get(project, op);
        if (kept?.digest) return kept.digest === sent ? 'known' : 'mismatch';
        sql.addEdit.run(project, update);
        if (kept) sql.setDigest.run(sent, project, op);
        else sql.addOp.run(project, op, now(), sent);
        return 'stored';
      });
    },

    command<R extends string>(project: string, op: string, command: string, make: () => Uint8Array, refusal: () => R | null): 'stored' | 'known' | 'mismatch' | 'deleted' | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        const asked = digest(`command\n${command}`);
        const kept = sql.op.get(project, op);
        if (kept) return kept.digest === asked ? 'known' : 'mismatch';
        sql.addEdit.run(project, make());
        sql.addOp.run(project, op, now(), asked);
        return 'stored';
      });
    },

    compact(project: string, state: Uint8Array): void {
      inTransaction(() => {
        sql.setState.run(state, project);
        sql.dropEdits.run(project);
      });
    },

    unusedPictures(project: string): Map<string, number> {
      return new Map(sql.unused.all(project).map((r) => [String(r.name), Date.parse(String(r.found_at))]));
    },

    markUnusedPictures(project: string, names: readonly string[], found: number): void {
      const at = new Date(found).toISOString();
      inTransaction(() => names.forEach((name) => sql.markUnused.run(project, name, at)));
    },

    unmarkUnusedPictures(project: string, names: readonly string[]): void {
      inTransaction(() => names.forEach((name) => sql.unmarkUnused.run(project, name)));
    },

    revisions(project: string, board: string): Revision[] {
      return sql.revisions.all(project, board).map((r) => ({
        id: String(r.id),
        at: String(r.taken_at),
        ...(r.name === null ? {} : { name: String(r.name) }),
        summary: String(r.summary),
        source: r.source as Revision['source'],
        hash: String(r.hash),
      }));
    },

    revision(project: string, board: string, id: string): Doc | null {
      const row = sql.drawing.get(project, board, id);
      return row ? (JSON.parse(String(row.drawing)) as Doc) : null;
    },

    addRevision<R extends string>(project: string, board: string, state: KeptState, refusal: () => R | null = () => null): 'stored' | 'deleted' | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        putState(project, board, state);
        return 'stored';
      });
    },

    restoreBoard<F extends string, R extends string>(project: string, board: string, make: () => { update: Uint8Array; replaced: KeptState | null } | F, refusal: () => R | null): 'stored' | 'deleted' | F | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        const made = make();
        if (typeof made === 'string') return made;
        if (made.replaced) putState(project, board, made.replaced);
        sql.addEdit.run(project, made.update);
        return 'stored';
      });
    },

    nameRevision<R extends string>(project: string, id: string, name: string, refusal: () => R | null = () => null): 'stored' | 'deleted' | R {
      return inTransaction(() => {
        const refused = refusal();
        if (refused) return refused;
        if (isDeleted(project)) return 'deleted';
        sql.nameRevision.run(name, project, id);
        return 'stored';
      });
    },

    revisionPictures(project: string): Set<string> {
      return new Set(sql.revisionPictures.all(project).map((r) => String(r.name)));
    },

    keepYamlBase(project: string, drawing: Doc): string {
      return inTransaction(() => {
        sql.dropOldYamlBases.run(oldestYamlBase());
        const text = JSON.stringify(drawing);
        const kept = sql.yamlBaseOf.get(project, drawing.id, digest(text));
        const token = kept ? String(kept.token) : yamlToken(project, drawing.id, randomUUID());
        sql.putYamlBase.run(token, project, drawing.id, now(), digest(text), text);
        sql.dropMoreYamlBases.run(project, drawing.id, project, drawing.id, YAML_BASES_PER_BOARD);
        return token;
      });
    },

    yamlBase(project: string, board: string, token: string): Doc | LostBase {
      const row = sql.yamlBase.get(token, project, board, oldestYamlBase());
      if (row) return JSON.parse(String(row.drawing)) as Doc;
      return token === yamlToken(project, board, token.split('.')[0]) ? 'expired-base' : 'unknown-base';
    },

    close(): void {
      db.close();
    },
  };
}
