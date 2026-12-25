import type { Doc } from '../model/types';
import type { CommandDenial } from './commands';
import { type Refusal, type Role, httpAddress } from './protocol';

/** Why the server does not do what the command line asks: the reasons an edit is refused for (see protocol.ts), or `failed`, nothing could be stored or read. */
export type CommandFailure = Refusal | 'read-only' | 'mismatch' | CommandDenial | 'failed';

type Failed = { ok: false; reason: CommandFailure; at?: string };
/** The answer to a command: `saved` once its edit is stored; `added`, the id of what it put on the board. */
export type CommandAnswer = { ok: true; status: 'saved'; op: string; added?: string } | Failed;
/** A project as the command line reads it. */
export interface ProjectAnswer {
  ok: true;
  project: string;
  title: string;
  role: Role;
  boards: Doc[];
}

const PROJECTS = 'projects';
const COMMANDS = 'commands';

export const projectAddress = (server: string, project: string): string => httpAddress(server, PROJECTS, project);
export const commandAddress = (server: string, project: string): string => httpAddress(server, PROJECTS, project, COMMANDS);

/** The project a request asks for (see projectAddress), and whether it is to edit it; null for any other path. */
export function projectOfPath(path: string): { project: string; commands: boolean } | null {
  const m = /\/projects\/([\w-]+)(\/commands)?$/.exec(path);
  return m && { project: m[1], commands: !!m[2] };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** What the server answered, or null for what is no answer of it. */
export function readProjectAnswer(v: unknown): ProjectAnswer | Failed | null {
  if (isRecord(v) && v.ok === true && Array.isArray(v.boards)) return v as unknown as ProjectAnswer;
  return readFailed(v);
}
export function readCommandAnswer(v: unknown, op: string): CommandAnswer | null {
  if (isRecord(v) && v.ok === true && v.status === 'saved' && v.op === op) return v as unknown as CommandAnswer;
  return readFailed(v);
}
const readFailed = (v: unknown): Failed | null => (isRecord(v) && v.ok === false && typeof v.reason === 'string' ? (v as Failed) : null);
