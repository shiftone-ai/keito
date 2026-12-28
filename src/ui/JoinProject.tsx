import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { SharedJoin } from '../collab/client';
import { keepJoin, readJoinLink } from '../collab/join';
import { openCollab } from '../model/store';
import { composing } from './keys';

/**
 * A window asking for a join link and opening the shared project it leads to by `open`, which tells
 * the user why when it cannot. The window stays until the project is on screen, the link's credential
 * then kept for the project's address to open it again (after ⌘R). Closed before that, it aborts the
 * signal `open` was given.
 */
export function JoinLinkDialog({ title, action, busy, open, close, children }: { title: string; action: string; busy: string; open: (join: SharedJoin, closed: AbortSignal) => Promise<boolean>; close: () => void; children?: ReactNode }) {
  const [link, setLink] = useState('');
  const [wrong, setWrong] = useState(false);
  const [joining, setJoining] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const opening = useRef<AbortController>(null);
  const said = useId();
  // The field that takes the IME's typing on a selected shape lets go of the focus while this is open (see Canvas's ImeCatcher).
  useEffect(() => {
    window.dispatchEvent(new Event('keito:overlay'));
    return () => void window.dispatchEvent(new Event('keito:overlay'));
  }, []);

  useEffect(() => () => opening.current?.abort(), []);

  async function join(): Promise<void> {
    const found = readJoinLink(link);
    setWrong(!found);
    if (!found || joining) return;
    setJoining(true);
    // Held on the field, not left on the page (where a click on 参加 puts it): the window's keys go on working.
    field.current?.focus();
    opening.current = new AbortController();
    const opened = await open(found, opening.current.signal);
    setJoining(false);
    if (!opened) {
      field.current?.select();
      return;
    }
    // Not kept before: a link turned away would take the place of the credential that opens the project now.
    keepJoin(found);
    close();
  }

  return (
    <div className="modal-bg" onPointerDown={close}>
      <div
        className="modal join-project"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            close();
          } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
            e.preventDefault();
            void join();
          } else if (e.key === 'Tab') {
            // Kept within the window: behind it, the project menu would open under it and take the typing.
            e.preventDefault();
            const stops = [...e.currentTarget.querySelectorAll<HTMLElement>('input, button:not(:disabled)')];
            const at = stops.indexOf(document.activeElement as HTMLElement);
            stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
          }
        }}
      >
        <header>
          <h2>{title}</h2>
          <button onClick={close} aria-label="閉じる">
            ×
          </button>
        </header>
        <div className="modal-body">
          {children}
          <label className="field">
            <span>参加リンク</span>
            <input
              ref={field}
              autoFocus
              value={link}
              aria-invalid={wrong}
              aria-describedby={wrong ? said : undefined}
              spellCheck={false}
              onChange={(e) => {
                setLink(e.target.value);
                setWrong(false);
              }}
            />
          </label>
          {wrong && (
            <p className="error" id={said} role="alert">
              参加リンクではありません（招待で受け取ったリンクを貼ってください）
            </p>
          )}
          <div className="join-project-actions">
            <button className="primary" disabled={!link.trim() || joining} onClick={() => void join()}>
              {joining ? busy : action}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Joining a shared project by its join link, pasted in: what opens it where there is no address to open the link in (the desktop app). */
export const JoinProject = ({ close }: { close: () => void }) => <JoinLinkDialog title="共有案件に参加" action="参加" busy="接続中…" open={openCollab} close={close} />;
