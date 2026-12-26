import { useEffect, useState } from 'react';
import { type Carried, followPictures, pictureOf } from '../collab/carry';
import type { SharedPictures } from '../collab/pictures';
import type { Doc } from '../model/types';

export function useCarried(docs: readonly Doc[], pictures: SharedPictures | null): Carried {
  const [carried, setCarried] = useState<Carried>({ srcs: new Map(), lost: new Map() });
  const names = [...new Set(docs.flatMap((d) => d.nodes.flatMap((n) => pictureOf(n) ?? [])))].sort().join();
  useEffect(() => {
    if (!pictures || !names) return;
    return followPictures(names.split(','), pictures, (name, got) =>
      setCarried((was) => {
        const now: Carried = { srcs: new Map(was.srcs), lost: new Map(was.lost) };
        now.lost.delete(name);
        if ('src' in got) now.srcs.set(name, got.src);
        else now.lost.set(name, got.lost);
        return now;
      }),
    );
  }, [names, pictures]);
  return carried;
}
