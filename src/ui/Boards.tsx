import { useEffect, useMemo, useState } from 'react';
import { type BoardKind, KINDS, KIND_ORDER } from '../model/kinds';
import { deletedBoards, restoreBoard, startBoard, useStore } from '../model/store';
import { type BoardInfo, type TrashedBoard, unreadableBoards } from '../platform/storage';
import { composing } from './keys';
import { SharedProjectBoards } from './SharedBoards';

/** The boards window opens on the list, or straight on the form for a new board. */
let startWithForm = false;
export function openBoards(create = false): void {
  startWithForm = create;
  useStore.getState().setPanel('boards');
}

const NO_PROJECT = '';
const projectLabel = (p: string): string => p || '案件なし';

function when(t: number): string {
  if (!t) return '';
  const d = new Date(t);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : `${d.getMonth() + 1}/${d.getDate()}`;
}

/** When a board was deleted, in words: today's by the time, older ones by the date. */
function whenDeleted(t: number): string {
  const d = new Date(t);
  const today = new Date();
  const time = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === today.toDateString() ? `今日 ${time}` : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

/** Boards deleted lately, each one click from coming back (and opening). */
function Trash({ done }: { done: () => void }) {
  const [list, setList] = useState<TrashedBoard[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    deletedBoards().then(setList, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  if (error) return <p className="error">{error}</p>;
  if (!list) return <p className="hint">読み込み中…</p>;
  if (!list.length) return <p className="hint">削除したボードはありません。</p>;
  return (
    <>
      <p className="hint">削除したボードは、ここから元の案件に戻せます。戻すと、そのボードが開きます。</p>
      <div className="board-cards">
        {list.map((t) => (
          <div key={t.key} className="board-card trashed">
            <b className={`kind-badge ${t.kind ?? 'system'}`}>{KINDS[t.kind ?? 'system']?.label ?? 'システム図'}</b>
            <span className="title">
              {t.title}
              <small>{projectLabel(t.project ?? NO_PROJECT)}</small>
            </span>
            <small>{whenDeleted(t.deleted)}に削除</small>
            <button
              className="mini"
              onClick={() =>
                restoreBoard(t.key).then(done, (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
              }
            >
              戻す
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

function UnreadableBoards() {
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
      {shared && 'この端末に、'}読み込めないボードが {folders.length} 件あります（フォルダ名）
      <ul>
        {folders.map((folder) => (
          <li key={folder}>{folder}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Projects and their boards. Boards are grouped by their project (案件名); each says what kind it
 * is. A new board is made here by choosing its kind, and a project can be renamed for all its
 * boards at once. A shared project on screen is listed first, apart from this machine's projects
 * (see SharedProjectBoards), whatever they are named.
 */
export function BoardsPanel() {
  const st = useStore.getState;
  const doc = useStore((s) => s.doc);
  const boards = useStore((s) => s.boards);
  const collab = useStore((s) => s.collab);
  // The board on screen as it is now (its title or project may have just been edited), when it is one of this machine's.
  const all: BoardInfo[] = useMemo(() => {
    if (collab) return boards;
    const here: BoardInfo = { id: doc.id, title: doc.meta.title, updated: Date.now(), project: doc.meta.project || undefined, kind: doc.kind };
    return [here, ...boards.filter((b) => b.id !== doc.id)];
  }, [boards, collab, doc.id, doc.meta.title, doc.meta.project, doc.kind]);
  const localOnScreen = collab ? null : doc.id;
  // The project of the board on screen, when it is one of this machine's.
  const mine = collab ? null : (doc.meta.project ?? NO_PROJECT);
  const projects = useMemo(() => {
    const latest = new Map<string, number>();
    for (const b of all) latest.set(b.project ?? NO_PROJECT, Math.max(latest.get(b.project ?? NO_PROJECT) ?? 0, b.updated));
    // The open board's project first, then the most recently worked on.
    return [...latest.keys()].sort((a, b) => (a === mine ? -1 : b === mine ? 1 : (latest.get(b) ?? 0) - (latest.get(a) ?? 0)));
  }, [all, mine]);
  const [project, setProject] = useState(mine ?? projects[0] ?? NO_PROJECT);
  const [shared, setShared] = useState(!!collab);
  const [form, setForm] = useState<{ kind: BoardKind; title: string; project: string } | null>(() =>
    startWithForm && !collab ? { kind: 'system', title: '', project: doc.meta.project ?? NO_PROJECT } : null,
  );
  const [renaming, setRenaming] = useState<string | null>(null);
  const [trash, setTrash] = useState(false);
  // The deleted boards of a shared project are listed with it: this list is only this machine's.
  const trashLabel = collab ? 'この端末で削除したボード' : '最近削除したボード';
  const pick = (p: { shared: boolean; trash: boolean }) => {
    setShared(p.shared);
    setTrash(p.trash);
  };
  const shown = all.filter((b) => (b.project ?? NO_PROJECT) === project).sort((a, b) => b.updated - a.updated);
  const close = () => st().setPanel(null);

  return (
    <div className="modal-bg" onPointerDown={close}>
      <div className="modal boards" onPointerDown={(e) => e.stopPropagation()}>
        <header>
          <h2>ボード一覧</h2>
          <button onClick={close}>×</button>
        </header>
        <UnreadableBoards />
        <div className="modal-body cols">
          <div className="col side projects">
            <h4>案件</h4>
            {collab && (
              <button className={`project${shared && !trash ? ' on' : ''}`} onClick={() => pick({ shared: true, trash: false })}>
                <span>{doc.meta.project}（共有中）</span>
                <small>{collab.boards.length}</small>
              </button>
            )}
            {projects.map((p) => (
              <button
                key={p || '-'}
                className={`project${p === project && !trash && !shared ? ' on' : ''}`}
                onClick={() => {
                  setProject(p);
                  pick({ shared: false, trash: false });
                }}
              >
                <span>{projectLabel(p)}</span>
                <small>{all.filter((b) => (b.project ?? NO_PROJECT) === p).length}</small>
              </button>
            ))}
            {!projects.includes(project) && !shared && (
              <button className="project on">
                <span>{projectLabel(project)}</span>
                <small>0</small>
              </button>
            )}
            {/* A project comes into being with its first board: the form asks for both. */}
            <button
              className="mini new-project"
              onClick={() => {
                setForm({ kind: 'system', title: '', project: '' });
                pick({ shared: false, trash: false });
              }}
            >
              ＋ 新しい案件
            </button>
            <button className={`project trash-link${trash ? ' on' : ''}`} onClick={() => pick({ shared: false, trash: true })}>
              <span>{trashLabel}</span>
            </button>
          </div>
          {trash ? (
            <div className="col">
              <div className="project-head">
                <h3>{trashLabel}</h3>
              </div>
              <Trash done={close} />
            </div>
          ) : shared && collab ? (
            <SharedProjectBoards collab={collab} withForm={startWithForm} close={close} />
          ) : (
          <div className="col">
            <div className="project-head">
              {renaming !== null ? (
                <input
                  autoFocus
                  value={renaming}
                  onChange={(e) => setRenaming(e.target.value)}
                  onKeyDown={(e) => {
                    if (composing(e)) return;
                    if (e.key === 'Enter' && renaming.trim()) {
                      st().renameProject(project, renaming);
                      setProject(renaming.trim());
                      setRenaming(null);
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setRenaming(null);
                    }
                  }}
                  // Clicking elsewhere keeps the name typed, as leaving any other field does.
                  onBlur={() => {
                    if (renaming.trim() && renaming.trim() !== project) {
                      st().renameProject(project, renaming);
                      setProject(renaming.trim());
                    }
                    setRenaming(null);
                  }}
                />
              ) : (
                <h3>{projectLabel(project)}</h3>
              )}
              {renaming === null && project !== NO_PROJECT && shown.length > 0 && (
                <button className="mini" data-tip="この案件のボードすべての案件名を変えます" onClick={() => setRenaming(project)}>
                  名前を変える
                </button>
              )}
              <span className="grow" />
              {!form && (
                <button className="primary" onClick={() => setForm({ kind: 'system', title: '', project })}>
                  ＋ 新しいボード
                </button>
              )}
            </div>
            {form && (
              <div className="new-board">
                <div className="kinds">
                  {KIND_ORDER.map((k) => (
                    <button key={k} className={`kind-card${form.kind === k ? ' on' : ''}`} aria-pressed={form.kind === k} onClick={() => setForm({ ...form, kind: k })}>
                      <b className={`kind-badge ${k}`}>{KINDS[k].label}</b>
                      <small>{KINDS[k].hint}</small>
                    </button>
                  ))}
                </div>
                <div
                  className="row"
                  onKeyDown={(e) => {
                    // Enter in the name makes the board (in the project's, it may be picking a suggestion);
                    // Escape puts the form away.
                    if (composing(e) || !(e.target instanceof HTMLInputElement)) return;
                    if (e.key === 'Enter' && !e.target.list) {
                      st().newBoard(startBoard(form.kind, form.title, form.project));
                      close();
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setForm(null);
                    }
                  }}
                >
                  <input autoFocus placeholder={`ボードの名前（空なら「${KINDS[form.kind].label}」）`} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
                  <input list="keito-projects" placeholder="案件名" value={form.project} onChange={(e) => setForm({ ...form, project: e.target.value })} />
                  <datalist id="keito-projects">
                    {projects.filter(Boolean).map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                  <button
                    className="primary"
                    onClick={() => {
                      st().newBoard(startBoard(form.kind, form.title, form.project));
                      close();
                    }}
                  >
                    作る
                  </button>
                  <button onClick={() => setForm(null)}>やめる</button>
                </div>
              </div>
            )}
            <div className="board-cards">
              {shown.map((b) => (
                <button
                  key={b.id}
                  className={`board-card${b.id === localOnScreen ? ' on' : ''}`}
                  onClick={() => {
                    if (b.id !== localOnScreen) st().openLocalBoard(b.id);
                    close();
                  }}
                >
                  <b className={`kind-badge ${b.kind ?? 'system'}`}>{KINDS[b.kind ?? 'system']?.label ?? 'システム図'}</b>
                  <span className="title">{b.title}</span>
                  <small>{b.id === localOnScreen ? '表示中' : when(b.updated)}</small>
                </button>
              ))}
              {!shown.length && !form && <p className="hint">この案件にはまだボードがありません。「＋ 新しいボード」から作れます。</p>}
            </div>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
