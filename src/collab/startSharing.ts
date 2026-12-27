import { drawingOf } from '../model/history';
import type { Doc, Node } from '../model/types';
import { assetOf } from '../platform/storage';
import type { SharedJoin } from './client';
import { SCHEMA } from './model';
import { sharedSrc } from './pictureRef';
import { denialOf, sendPicture } from './pictures';
import { refusalText } from './refusals';
import { type ProjectStart, type StartAsked, type StartFailure, readStartAnswer, startAddress } from './startProtocol';

const UNSURE = '共有が始まったかを確認できません。サーバーが動いているかを確かめて、もう一度「共有を始める」を押してください（始まっていれば、そのまま開きます）';

const FAILURES: Partial<Record<StartFailure, (at: string) => string>> = {
  started: () => 'この共有先では、すでにほかの内容で共有が始まっています。開くには、「共有案件に参加…」にこの参加リンクを貼ってください',
  'read-only': () => '閲覧のみの招待では、共有を始められません',
  schema: () => 'この版の keito は、共同編集先のサーバーの版と合いません',
  malformed: () => '共同編集先が、この案件の内容を読み取れませんでした',
  pictures: () => '共同編集先に届いていない画像があります。もう一度「共有を始める」を押してください',
  unheld: (at) => `共有案件に入れられない内容があります: ${at}`,
  'hosts-differ': (at) => `「${at}」の動作ホストが、ボードによって違います。同じ動作ホストにするか、つなぎを外してください`,
  failed: () => '共同編集先が保存できませんでした。もう一度「共有を始める」を押してください',
};

const failureText = (reason: StartFailure, at = ''): string => FAILURES[reason]?.(at) ?? refusalText(reason as Parameters<typeof refusalText>[0]);

async function withSharedPictures(board: Doc, urlOf: (board: string, src: string) => string, found: Map<string, Blob>): Promise<Doc> {
  const nodes: Node[] = [];
  for (const n of board.nodes) {
    if (n.type !== 'image') {
      nodes.push(n);
      continue;
    }
    const picture = await assetOf(urlOf(board.id, n.src)).catch(() => null);
    if (!picture) throw new Error(`「${board.meta.title}」の画像「${n.text || n.id}」を読み込めません`);
    found.set(picture.name, picture.blob);
    nodes.push({ ...n, src: sharedSrc(picture.name) });
  }
  return { ...drawingOf(board), nodes };
}

async function send(join: SharedJoin, name: string, picture: Blob): Promise<void> {
  const res = await sendPicture(join, name, picture).catch(() => null);
  if (!res) throw new Error(refusalText('unreachable'));
  if (!res.ok) throw new Error(`画像を共同編集先に保存できません（${res.status < 500 || res.status === 507 ? await denialOf(res) : `サーバーの応答 ${res.status}`}）`);
}

/**
 * Start the prepared project `join` leads to from the boards of a project of this machine, their
 * pictures (each at `urlOf`) sent first. The boards are only read. Rejects, in words for the user,
 * when the project was not started, or cannot be told to be; asked again with the same boards, it is
 * not started twice.
 */
export async function startSharing(join: SharedJoin, { title, boards }: ProjectStart, urlOf: (board: string, src: string) => string): Promise<void> {
  const pictures = new Map<string, Blob>();
  const asked: StartAsked = { schema: SCHEMA, title, boards: [] };
  for (const board of boards) asked.boards.push(await withSharedPictures(board, urlOf, pictures));
  for (const [name, picture] of pictures) await send(join, name, picture);
  const answered = await fetch(startAddress(join.server, join.project), {
    method: 'POST',
    headers: { Authorization: `Bearer ${join.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(asked),
  })
    .then((res) => res.json())
    .catch(() => null);
  const answer = readStartAnswer(answered);
  if (!answer) throw new Error(UNSURE);
  if (!answer.ok) throw new Error(failureText(answer.reason, answer.at));
}
