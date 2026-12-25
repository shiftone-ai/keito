import { fromYaml } from './dsl';
import { randomId } from './ids';
import { emptyDoc } from './store';
import type { Doc } from './types';

export function boardOfFile(name: string, text: string): Doc {
  if (/\.ya?ml$/i.test(name)) return fromYaml(text, emptyDoc(name.replace(/\.ya?ml$/i, '')));
  const doc = JSON.parse(text) as Doc;
  if (doc.version !== 1 || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) throw new Error('keito のファイルではありません');
  return { ...doc, id: randomId() };
}
