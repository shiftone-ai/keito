import { useStore } from '../model/store';
import { ask, shortcuts } from '../platform/io';

const when = (at: string): string => new Date(at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Shown across the top of a board while edits a page closed on, and could not save, wait to be brought back or let go. */
export function UnsavedBanner() {
  const first = useStore((s) => (s.viewing ? undefined : s.unsaved[0]));
  if (!first) return null;
  const st = useStore.getState;
  const discard = async () => {
    if ((await ask('保存されていない変更を破棄しますか？ 破棄した変更は元に戻せません。')) && st().unsaved[0] === first) st().discardUnsaved();
  };
  return (
    <div className="rev-banner unsaved" role="region" aria-label="保存されていない変更">
      <span className="why" role="alert">
        <b>{when(first.at)} に閉じたときの変更が保存されていません。</b>{shortcuts('復元すると、自分の変更だけを今の図に加えます（⌘Z で戻せます）。')}
      </span>
      <span className="actions">
        <button onClick={() => void discard()}>破棄</button>
        <button className="primary" onClick={() => st().restoreUnsaved()}>
          復元
        </button>
      </span>
    </div>
  );
}
