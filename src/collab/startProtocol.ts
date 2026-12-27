import type { Doc } from '../model/types';
import { type Refusal, httpAddress } from './protocol';

/**
 * Starting a shared project from the boards of a project of one machine: POST `…/projects/<project>/start`
 * with an editor's invite to a project prepared for it, once the pictures the boards refer to have
 * been sent. The server writes the whole project in one go, once: the same start sent again is
 * answered as the first was, and any other is refused as `started`.
 */
export interface ProjectStart {
  title: string;
  boards: Doc[];
}

/** A start as sent, with the schema the client reads and writes. */
export interface StartAsked extends ProjectStart {
  schema: number;
}

/**
 * Why what is sent cannot be made a shared project: `malformed`, it cannot be read; `unheld`, a
 * shared board does not hold something of it; `hosts-differ`, a piece of software on several boards
 * runs on another device on each; `pictures`, the server has not been sent a picture of it.
 */
export type StartDenial = 'malformed' | 'unheld' | 'hosts-differ' | 'pictures';
export type StartFailure = Refusal | 'read-only' | 'started' | 'method' | StartDenial | 'failed';

/** `at`: what of the project is the reason, in the user's words for it. */
export type StartAnswer = { ok: true } | { ok: false; reason: StartFailure; at?: string };

export const startAddress = (server: string, project: string): string => httpAddress(server, 'projects', project, 'start');

/** The project a request is to start (see startAddress); null for any other path. */
export const startOfPath = (path: string): string | null => /\/projects\/([\w-]+)\/start$/.exec(path)?.[1] ?? null;

/** What the server answered, or null for what is no answer of it. */
export function readStartAnswer(v: unknown): StartAnswer | null {
  const answer = v as Partial<Extract<StartAnswer, { ok: false }>> | { ok: true } | null;
  if (answer?.ok === true) return { ok: true };
  return answer?.ok === false && typeof answer.reason === 'string' ? { ok: false, reason: answer.reason, ...(typeof answer.at === 'string' ? { at: answer.at } : {}) } : null;
}
