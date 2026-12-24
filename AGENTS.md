# keito

TD 向けの系統図・構成図・配線図のエディター。ブラウザ、デスクトップアプリ（Tauri）、CLI で同じボードを編集する。

- 構成・コマンド・共有案件の仕様: [docs/development.md](docs/development.md)
- 利用者向けの動作: [docs/guide.md](docs/guide.md)
- ボードのファイルの操作: [.claude/skills/keito/SKILL.md](.claude/skills/keito/SKILL.md)

## 検査

CI は Node 26 を使用する。PR の作成前に次のコマンドを実行する。

```sh
npm ci
npm run check:collab-imports
npm run typecheck
npm test
```

- 画面の操作を変更したら、`npx playwright test` も実行する。初回は `npx playwright install chromium` が必要。同時に実行するときは `KEITO_E2E_PORT` でポートを分ける。
- `src-tauri/` を変更したら、`npx vite build` の後に `src-tauri/` で `cargo test --locked` を実行する。

## 変更時の制約

- `boards/` の `board.json` を直接編集しない。`npm run keito` を使用する。
- `src/model/` は UI に依存させない。
- `src/canvas/` の描画は、画面と書き出しで共用する。描画を変更したら両方を確認する。
- 保存とファイルの入出力は `src/platform/` を経由する。ブラウザ版とデスクトップアプリの両方で動作させる。
- 共有案件に入る経路を追加するときは、`server/collab/access.ts` の `authenticate` と `authorize` で権限を確認する。
- 利用者に見える動作を変更したら、同じ PR で `docs/guide.md` を更新する。構成や共有案件の仕様を変更したら、`docs/development.md` も更新する。

## PR

このリポジトリは公開の fork。PR は `shiftone-ai/keito` の `main` に作成し、fork 元には作成しない。`gh pr create` には `--repo shiftone-ai/keito` を指定する。
