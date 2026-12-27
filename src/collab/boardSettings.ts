import * as Y from 'yjs';
import type { CustomSignal, Doc } from '../model/types';
import { type Check, type YMap, isBoolean, isNumber, isString } from './entries';

/**
 * A board's settings as the project holds them (see model.ts for the rest of the board):
 *
 * settings: Y.Map { …each setting of CHECKS that is set, a key of its own }
 *
 * Written as the project is started from a machine's boards (see startState.ts), and only read since:
 * a shared board does not take changes of its settings yet (see scope.ts).
 */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isCustomSignal = (v: unknown): v is CustomSignal => isRecord(v) && [v.id, v.label, v.prefix, v.color].every(isString);

const CHECKS = {
  cableIdLabels: isBoolean,
  lengthLabels: isBoolean,
  stackedLabels: isBoolean,
  protocolLabels: isBoolean,
  labelSize: isNumber,
  hops: isBoolean,
  signals: (v) => Array.isArray(v) && v.every(isCustomSignal),
  signalColors: (v) => isRecord(v) && Object.values(v).every(isString),
  powerTags: isBoolean,
} satisfies Partial<Record<keyof Doc, Check>>;

type Setting = keyof typeof CHECKS;
export const SETTINGS = Object.keys(CHECKS) as Setting[];

/** The settings a board of the project holds; none for what is no board. */
export function readSettings(board: unknown): Pick<Doc, Setting> {
  const held = board instanceof Y.Map ? board.get('settings') : undefined;
  if (!(held instanceof Y.Map)) return {};
  return Object.fromEntries(SETTINGS.flatMap((key) => (CHECKS[key](held.get(key)) ? [[key, held.get(key)]] : [])));
}

/** Give a board just put in the project its settings, within the caller's transaction. */
export function putSettings(board: YMap, doc: Doc): void {
  const settings = new Y.Map<unknown>();
  board.set('settings', settings);
  for (const key of SETTINGS) if (doc[key] !== undefined) settings.set(key, doc[key]);
}
