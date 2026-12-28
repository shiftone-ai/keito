import { type ReactNode, useEffect, useState } from 'react';
import { useStore } from '../model/store';
import { unreadableBoards } from '../platform/storage';

/** The folders of this machine's boards that cannot be read, and so are in no list, with what that comes to where they are shown (`children`). */
export function UnreadableBoards({ children }: { children?: ReactNode }) {
  const boards = useStore((s) => s.boards);
  const shared = useStore((s) => !!s.collab);
  const [folders, setFolders] = useState<string[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let stale = false;
    unreadableBoards().then(
      (found) => {
        if (stale) return;
        setFolders(found);
        setError('');
      },
      (e: unknown) => {
        if (!stale) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => void (stale = true);
  }, [boards]);
  if (error) return <p className="error unreadable">読み込めないボードを確認できませんでした: {error}</p>;
  if (!folders.length) return null;
  return (
    <div className="error unreadable" role="status">
      {shared && 'この端末に、'}読み込めないボードが {folders.length} 件あります（フォルダ名）{children}
      <ul>
        {folders.map((folder) => (
          <li key={folder}>{folder}</li>
        ))}
      </ul>
    </div>
  );
}
