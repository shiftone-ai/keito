import { randomUUID } from 'node:crypto';
import { type CommandFailure, commandAddress, projectAddress, readCommandAnswer, readProjectAnswer } from '../src/collab/commandProtocol';
import type { SharedJoin } from '../src/collab/client';
import { readJoinLink } from '../src/collab/join';

export const SHARED_HELP = `keito shared — 共有案件を、参加リンクの招待で読み書きする

使い方: KEITO_SHARED_LINK='<参加リンク>' keito shared <コマンド>

  boards                         案件名・権限・ボードの一覧（id・タイトル・種類）
  show [ボード id]                ボードの内容（省略するとすべてのボード）
  edit [ファイル|-] [--op 操作ID]  JSON の操作を 1 つ実行する（- または省略で標準入力）

結果は標準出力に JSON で出ます。成功は {"ok":true,…} で終了コード 0、失敗は {"ok":false,"reason":…} で終了コード 1、
使い方の誤りは {"ok":false,"reason":"usage",…} で終了コード 2 です。edit は、共同編集サーバーが変更を保存してから成功を返します。
reason が no-answer・failed のときは、結果の op を --op に渡して同じ操作を送り直せます。保存済みでも、二重には変更しません。

操作（id は show で確かめます。追加したものの id は、結果の added に出ます）:
  {"type":"addDevice","board":"…","device":{"text":"メインPC","ip":"10.0.0.1","ports":[{"name":"HDMI","side":"right","signal":"video"}]}}
  {"type":"changeDevice","board":"…","device":"…","set":{"text":"予備PC","ip":null,"note":{"append":"\\n要確認"}}}
  {"type":"removeDevice","board":"…","device":"…"}
  {"type":"addPort","board":"…","device":"…","port":{"name":"LAN","side":"left","signal":"lan"}}
  {"type":"changePort","board":"…","device":"…","port":"…","set":{"signal":"lan"}}
  {"type":"removePort","board":"…","device":"…","port":"…"}
  {"type":"addLine","board":"…","line":{"from":{"node":"…","port":"…"},"to":{"node":"…","port":"…"},"length":5}}
  {"type":"changeLine","board":"…","line":"…","set":{"to":{"node":"…","port":"…"},"cableId":"HDMI-10"}}
  {"type":"removeLine","board":"…","line":"…"}
  {"type":"linkDevice","board":"…","device":"…","to":{"board":"…","device":"…"}}   ほかのボードの機材と同じものにする
  {"type":"unlinkDevice","board":"…","device":"…"}
  {"type":"runOn","board":"…","device":"…","host":{"board":"…","device":"…"}}       動作ホスト（null で指定をやめる）
  {"type":"deleteSharedDevice","board":"…","device":"…"}                            すべてのボードから共有機材を消す

set に書いた項目だけを変えます。null は項目を消します（note・ポートの name・線の label は空の文字列になります）。
text・name・note・label の {"append":"…"} は、今の文字の後ろに足します。
機材の text・x・y、ポートの side・signal、線の signal・arrow・from・to は空にできません（reason は required）。`;

type Reason = CommandFailure | 'usage' | 'no-answer';

const MESSAGES: Record<Reason, string> = {
  usage: '使い方が正しくありません（keito shared help）',
  'no-answer': '共同編集サーバーの応答を確認できません（操作は保存されている場合があります）',
  'no-access': '共有案件に接続できません（参加の権限がないか、案件がありません）',
  revoked: 'この共有案件への招待は取り消されました',
  deleted: 'この共有案件は削除されています',
  schema: 'サーバーの keito のバージョンでは開けない共有案件です',
  waiting: 'この共有案件は、まだ共有が始まっていません',
  'read-only': '閲覧のみの招待では編集できません',
  mismatch: '同じ操作 ID で、内容の異なる変更が保存されています',
  unsupported: 'この操作には対応していません',
  malformed: '操作の書き方が正しくありません',
  required: 'この項目は空にできません',
  missing: '対象が見つかりません',
  invalid: '今のボードでは、この操作はできません',
  failed: '共同編集サーバーが処理できませんでした',
};

function print(result: object): void {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
function failed(reason: Reason, more: { op?: string; at?: string } = {}): number {
  print({ ok: false, reason, message: MESSAGES[reason] ?? reason, ...more });
  return reason === 'usage' ? 2 : 1;
}

function joinGiven(): SharedJoin | null {
  const join = readJoinLink(process.env.KEITO_SHARED_LINK ?? '');
  if (!join) return null;
  try {
    projectAddress(join.server, join.project);
    return join;
  } catch {
    return null;
  }
}

async function answerOrNull(address: string, token: string, body?: string): Promise<unknown> {
  try {
    const response = await fetch(address, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    return await response.json();
  } catch {
    return null;
  }
}

async function look({ server, project, token }: SharedJoin, contents: boolean, board?: string): Promise<number> {
  const answer = readProjectAnswer(await answerOrNull(projectAddress(server, project), token));
  if (!answer) return failed('no-answer');
  if (!answer.ok) return failed(answer.reason, { at: answer.at });
  const boards = board ? answer.boards.filter((b) => b.id === board) : answer.boards;
  if (board && !boards.length) return failed('missing', { at: 'board' });
  print({ ...answer, boards: contents ? boards : boards.map((b) => ({ id: b.id, title: b.meta.title, kind: b.kind ?? 'system' })) });
  return 0;
}

async function edit({ server, project, token }: SharedJoin, op: string, text: string): Promise<number> {
  let command: unknown;
  try {
    command = JSON.parse(text);
  } catch {
    return failed('malformed', { op, at: 'command' });
  }
  const answer = readCommandAnswer(await answerOrNull(commandAddress(server, project), token, JSON.stringify({ op, command })), op);
  if (!answer) return failed('no-answer', { op });
  if (!answer.ok) return failed(answer.reason, { op, at: answer.at });
  print(answer);
  return 0;
}

const MOST_ARGUMENTS: Record<string, number> = { help: 0, boards: 0, show: 1, edit: 1 };

/** Run a command on a shared project, its result printed as JSON; returns the exit code. `input` reads a file, or the standard input. */
export async function shared(args: string[], input: (file: string | undefined) => Promise<string>): Promise<number> {
  const [command = 'help', ...rest] = args;
  if (!Object.hasOwn(MOST_ARGUMENTS, command)) return failed('usage', { at: 'command' });
  const opAt = rest.indexOf('--op');
  const [, op] = opAt < 0 ? [] : rest.splice(opAt, 2);
  if (opAt >= 0 && (command !== 'edit' || !op || op.startsWith('--'))) return failed('usage', { at: '--op' });
  if (rest.length > MOST_ARGUMENTS[command] || rest.some((arg) => arg.startsWith('--'))) return failed('usage', { at: 'arguments' });
  if (command === 'help') {
    console.log(SHARED_HELP);
    return 0;
  }
  const join = joinGiven();
  if (!join) return failed('usage', { at: 'KEITO_SHARED_LINK' });
  const [arg] = rest;
  if (command !== 'edit') return look(join, command === 'show', arg);
  if ((!arg || arg === '-') && process.stdin.isTTY) return failed('usage', { at: 'file' });
  const text = await input(arg).catch(() => null);
  return text === null ? failed('usage', { at: 'file' }) : edit(join, op ?? randomUUID(), text);
}
