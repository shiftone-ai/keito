/**
 * Taking pictures out of a shared project with the drawing they are on: a board duplicated or copied
 * to this machine, or nodes pasted elsewhere. The drawing only refers to them (see pictureRef.ts),
 * and outside the project its references would never show anything.
 */
import type { Edge, Node } from '../model/types';
import { toDataUrl } from '../platform/storage';
import { sharedName } from './pictureRef';
import type { SharedPictures } from './pictures';

interface Drawing {
  nodes: Node[];
  edges: Edge[];
}

/** The name of the shared project's picture a node shows; null for any other node. */
export const pictureOf = (n: Node): string | null => (n.type === 'image' ? sharedName(n.src) : null);

/** Pictures read from a shared project: the `src` each has outside it, by name, and why each of the others has none. */
export interface Carried {
  srcs: Map<string, string>;
  lost: Map<string, string>;
}

/**
 * Read the pictures of `nodes` from their project and keep each by `place`, which resolves to its
 * `src` there; without it, that is the picture itself (which externalize puts in a board's folder).
 */
export async function carryPictures(nodes: Node[], pictures: SharedPictures, place = async (dataUrl: string): Promise<string> => dataUrl): Promise<Carried> {
  const names = [...new Set(nodes.flatMap((n) => pictureOf(n) ?? []))];
  const read = await Promise.allSettled(names.map((name) => pictures.read(name)));
  const carried: Carried = { srcs: new Map(), lost: new Map() };
  // One at a time: the first may have to make the folder the pictures go into.
  for (const [i, name] of names.entries()) {
    const got = read[i];
    try {
      if (got.status === 'rejected') throw got.reason;
      carried.srcs.set(name, await place(await toDataUrl(got.value)));
    } catch (e) {
      carried.lost.set(name, e instanceof Error ? e.message : String(e));
    }
  }
  return carried;
}

export function followPictures(names: readonly string[], pictures: SharedPictures, hear: (name: string, got: { src: string } | { lost: string }) => void): () => void {
  let live = true;
  const stops = names.map((name) => {
    let had = false;
    const read = async (): Promise<void> => {
      try {
        const src = await toDataUrl(await pictures.read(name));
        had = true;
        if (live) hear(name, { src });
      } catch (e) {
        if (live) hear(name, { lost: e instanceof Error ? e.message : String(e) });
      }
    };
    const stop = pictures.watch(name, () => void (!had && pictures.view(name).url && read()));
    void read();
    return stop;
  });
  return () => {
    live = false;
    stops.forEach((stop) => stop());
  };
}

export function withPictures<T extends Drawing>(drawing: T, { srcs }: Pick<Carried, 'srcs'>): T {
  const srcOf = (n: Node): string | undefined => srcs.get(pictureOf(n) ?? '');
  if (!drawing.nodes.some(srcOf)) return drawing;
  return { ...drawing, nodes: drawing.nodes.map((n) => (srcOf(n) ? ({ ...n, src: srcOf(n) } as Node) : n)) };
}

/** A drawing with its pictures as carried out of their project, without those that were not, nor the lines joined to them. */
export function withCarried<T extends Drawing>(drawing: T, { srcs }: Carried): T {
  const nodes = drawing.nodes.flatMap((n) => {
    const name = pictureOf(n);
    if (!name) return [n];
    const src = srcs.get(name);
    return src === undefined ? [] : [{ ...n, src } as Node];
  });
  const there = new Set(nodes.map((n) => n.id));
  return { ...drawing, nodes, edges: drawing.edges.filter((e) => there.has(e.from.node) && there.has(e.to.node)) };
}

/** Why pictures were not carried, as the user is told it. */
export const lostWhy = ({ lost }: Carried): string => `理由: ${[...new Set(lost.values())].join('、')}`;
