/**
 * Why a command is refused: `unsupported`, no command of that type; `malformed`, a field missing,
 * unknown or not what it must be; `required`, a field emptied that cannot be; `missing`, what it names is not on the board; `invalid`, the board
 * as it is does not allow it. For a board's YAML (see boardYaml.ts), also: `no-base`, it does not say
 * which state of the board it was edited from; `unknown-base`, that board never had the state it names;
 * `expired-base`, the server no longer keeps that state; `conflict`, what it changes has changed since.
 */
export type CommandDenial = 'unsupported' | 'malformed' | 'required' | 'missing' | 'invalid' | 'no-base' | LostBase | 'conflict';

/** Why the state of a board its YAML was edited from cannot be had. */
export type LostBase = 'unknown-base' | 'expired-base';

/**
 * One thing a board's YAML and someone else both changed since the state it was edited from: `changed`,
 * the same item to another value (or an item of what the YAML takes off); `deleted`, what the YAML
 * changes or connects to is gone; `taken`, the id the YAML adds something under is in use;
 * `connected`, a line has been connected to what the YAML takes off. `at` is its place in the YAML.
 */
export interface Conflict {
  at: string;
  kind: 'changed' | 'deleted' | 'taken' | 'connected';
  /** The item in the state edited from, in the YAML and on the board now; null for one not set. */
  base?: unknown;
  yaml?: unknown;
  now?: unknown;
}

/** What a refusal says besides its reason and field: every conflict, or what is wrong with the YAML in words. */
export interface RefusalDetail {
  conflicts?: Conflict[];
  detail?: string;
}

/** A command refused, with the field that is the reason. Nothing of it is written. */
export class CommandRefusal extends Error {
  constructor(readonly reason: CommandDenial, readonly at: string, readonly more: RefusalDetail = {}) {
    super(`${reason}: ${at}`);
  }
}
