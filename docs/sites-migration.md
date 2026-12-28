# ChatGPT Sites への移行

Docker Compose（React + FastAPI + PostgreSQL + スケジューラ）で動いていた tally を、ChatGPT Sites だけで完結して動くように移行した記録と手順です。

## 構成の変化

| 項目 | 移行前 | ChatGPT Sites |
| --- | --- | --- |
| 実行環境 | Docker（frontend / backend / scheduler / db） | Sites の Worker 1つ（Cloudflare Workers） |
| フロントエンド | vinext（React） | 変更なし（同じ `app/wallet-app.tsx`） |
| API | FastAPI（`backend/`） | TypeScript に移植し Worker 内で実行（`server/api.ts`、`/api/v1/*` は同じパス・同じ JSON） |
| データベース | PostgreSQL | Sites 内蔵 D1（SQLite）。スキーマは `db/schema.ts`、マイグレーションは `drizzle/` |
| 認証 | メール＋パスワード、HttpOnly セッション Cookie | 変更なし。scrypt ハッシュも同じ形式なので既存パスワードでそのままログインできる |
| MCP | FastMCP（Streamable HTTP）`/mcp/<URL秘密値>` | 同じパス・同じツール18種をステートレスな Streamable HTTP で実装（`server/mcp.ts`） |
| 定期取引・カード自動引落 | 1時間ごとのスケジューラコンテナ | アクセス時に未実行分を冪等に処理（下記） |
| パスワード再設定メール | SMTP | 管理者が再設定リンクを発行（任意で Resend の HTTPS API） |
| バックアップ／復元 | JSON（schema_version 2） | 同じ形式。旧環境で書き出したバックアップもそのまま復元可能 |

`backend/`（FastAPI）は移行元の参照実装として残しています。Sites のビルドには含まれません。

## Sites の制約と代替手段

| 制約（Sites の仕様） | 影響 | 代替手段 |
| --- | --- | --- |
| 外部への TCP 接続不可（DB は D1 のみ） | PostgreSQL にそのまま接続できない | 全データを ID・パスワードハッシュごと D1 へ移す一括移行機能 |
| 常駐プロセス・cron の記載なし | スケジューラコンテナが使えない | ①ログイン・一覧表示・MCP 呼び出しのたびに期日を過ぎた定期取引／カード引落を処理（ユーザーごとに最大1分1回、重複作成は一意制約で防止）②`POST /api/v1/cron/run`（`CRON_SECRET` 設定時のみ有効）を ChatGPT のスケジュール等から呼ぶ ③将来 cron が使えれば `worker/index.ts` の `scheduled()` がそのまま動く。取引日は本来の実行日で記録されるため、結果は1時間ごとの実行と同じ |
| SMTP 不可 | 再設定メールが送れない | 設定画面のユーザー管理で管理者が一回限りの再設定リンクを発行。`RESEND_API_KEY`・`MAIL_FROM`・`FRONTEND_URL` を設定すればメール送信も可能 |
| 非公開サイトは全リクエストに ChatGPT ログインが必要 | 外部の MCP クライアントが届かない | ChatGPT で `generate_siwc_bypass_token` を実行して得たトークンを、MCP クライアントのヘッダー `OAI-Sites-Authorization: Bearer <token>` に設定（MCP URL 自体のユーザー分離はそのまま）。公開サイトにすればヘッダーは不要 |
| 1回のリクエストのクエリ数上限 | 残高・資産推移の口座ごとのクエリ | 一括取得と集計に書き換え（結果は同一） |

## 環境変数（Sites のサイト設定 → 環境変数とシークレット）

| 名前 | 用途 |
| --- | --- |
| `ADMIN_EMAIL` | このメールアドレスで新規登録したユーザーを管理者にする（移行したユーザーの権限はそのまま） |
| `CRON_SECRET`（任意・シークレット） | `POST /api/v1/cron/run` の認証用 |
| `MCP_PUBLIC_BASE_URL`（任意） | MCP URL のホストを固定したい場合 |
| `RESEND_API_KEY`・`MAIL_FROM`・`FRONTEND_URL`（任意） | 再設定メールを HTTPS API で送る場合 |

## 既存データの移行手順

1. 旧環境の PostgreSQL を起動する（`docker start tally-db-1`、または `docker compose up db`）。
2. 完全ダンプを書き出す。

   ```bash
   npm run export:postgres
   ```

   `outputs/tally-full-dump.json` に、ユーザー（パスワードハッシュ）・セッション・MCP 接続 URL・口座・カテゴリ・取引・定期取引・カード精算・評価額がすべて入ります。`outputs/` は Git 管理外です。
3. 空の状態でデプロイした Sites を開き、ログイン画面の「既存データを移行」を選ぶ。
4. ダンプファイルを選び、移行元の管理者のメールアドレスとパスワードを入力して「データを移行してログイン」。
   - パスワードはダンプ内のハッシュで照合するため、デプロイ時の秘密値は不要です。
   - 取り込みはユーザーが1人もいない DB でだけ実行でき、1回のトランザクションで行われます。
5. 取り込み後、停止していた期間の定期取引・カード引落が自動で追いつき処理されます。
6. 確認できたら手元の `outputs/tally-full-dump.json` を削除してください。

逆方向（Sites から書き出し）は、管理者の設定画面「全データを書き出す（移行用）」で同じ形式のファイルを保存できます。

## 開発とテスト

```bash
npm install
npm run dev          # http://localhost:3000（ローカル D1 は .wrangler/state）
npm test             # ビルド後、workerd + ローカル D1 で API・MCP・移行の結合テスト
npm run db:generate  # db/schema.ts を変えたらマイグレーションを生成
```

ローカル D1 にスキーマを入れる場合：

```bash
npx wrangler d1 execute site-creator-d1 --local --config dist/server/wrangler.json --persist-to .wrangler/state --file drizzle/0000_initial.sql
```
