import { shareProject } from '../model/store';
import { JoinLinkDialog } from './JoinProject';
import { UnreadableBoards } from './UnreadableBoards';

/** Sharing the project on screen, one of this machine, in the place the server's administrator prepared for it. */
export const ShareProject = ({ title, boards, close }: { title: string; boards: number; close: () => void }) => (
  <JoinLinkDialog title="この案件を共有" action="共有を始める" busy="共有を始めています…" open={shareProject} close={close}>
    <p>
      「{title}」のボード {boards} 枚と画像を、共有先にコピーして共有を始めます。サーバーの管理者から受け取った、編集の参加リンクを貼ってください。
    </p>
    <UnreadableBoards>。共有案件には入りません</UnreadableBoards>
    <p className="hint">
      この端末にある元の案件は、変わらずに残ります。共有を始めたあとの編集は、元の案件には入りません。履歴はコピーしません。シーケンス図の処理にピン留めした付箋は、ピン留めを外してコピーします。
    </p>
  </JoinLinkDialog>
);
