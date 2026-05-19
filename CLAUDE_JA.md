# mdview — Claude Code Project Rules

## リポジトリ運用 (CRITICAL)

mdview は **2 リポジトリ運用** です。**公開タイミングはユーザーが明示的に決定** します。

| Remote 名 | URL | 用途 |
|---|---|---|
| `origin` | `https://github.com/hawkymisc/mdview-dev.git` (**private**) | **デフォルト**。日常の開発 push / PR / マージはここ |
| `public` | `https://github.com/hawkymisc/mdview.git` (**public**) | リリース時のみユーザー指示で同期 |

### 禁止事項 (default)

- **`public` への push は禁止**。`git push public ...` / `gh ... --repo hawkymisc/mdview` 系は **ユーザーが明示的に指示しない限り行ってはならない**
- 「`/ship` 等で自動マージ → 自動 public 同期」のようなフローも禁止。Auto モードでも public への mirror は default で実行しない
- `public` の既存 PR / Issue / リリースに対する write 操作 (close / comment / merge) も同様にユーザー明示指示を要する

### 許可される操作 (default)

- `origin` (= mdview-dev / private) への push / PR 作成 / マージ / Issue 起票
- `public` からの fetch / read-only な参照 (`gh pr view --repo hawkymisc/mdview` 等)

### 「明示的指示」の判定基準

以下のような表現があった場合のみ public への反映を実行する:

- 「public に push して」「public に反映」「mdview (public) にリリース」
- 「`hawkymisc/mdview` の main を更新して」 (public repo 名を直接指定)
- 「release タグを public に切って」
- 「OSS にリリース」「公開リポジトリに反映」

曖昧な場合 (例: 「push して」だけ) は **private (origin) と解釈** する。確認したい場合は AskUserQuestion で 1 行確認する。

### Public 同期の標準手順 (ユーザー指示時)

ユーザーが明示指示した場合の典型フロー:

```bash
# 1. private 側で確定した main を public に同期
git push public main

# 2. リリースタグを切る場合
git tag -a v0.5.0 -m "..." && git push public v0.5.0

# 3. 必要なら public 側で GitHub Release を作成
gh release create v0.5.0 --repo hawkymisc/mdview --notes "..."
```

PR ベースで public 反映する場合は、private で merge 済みの main を public に push するだけで足る。public 側に PR を別途作る必要はない (整合性確認のためにのみ作る選択肢はあり、その場合もユーザーに事前確認)。

### Branch / PR の対応関係

- 開発ブランチは **private にのみ** push する
- private 側で PR を立ててマージ
- ブランチ削除は private 側で行う。public には未マージブランチを露出させない

### 緊急時の例外

- public 側の **セキュリティ脆弱性に対する hotfix** は、commit 前にユーザーに必ず確認 (`destructive-operations.md` の checkpoint に該当)
- public 側の Issue への返信 / 受領は public への "write" 行為に含まれるため、これも明示指示を要する

## その他のプロジェクト固有ルール

### Plugin / CLI Versioning

機能追加 PR では `package.json` の version を bump する。v0.x.x の minor は新機能、patch は bugfix / docs。

### テスト構成

- ユニット: `npm test` (Node 18+ の `node --test`)
- E2E: `npx playwright test` (Chromium、初回 `npx playwright install chromium` が必要)
- PR マージ前は両方 GREEN + 実機動作確認を完了させる (`~/.claude/rules/pre-merge-verification.md` 準拠)

### Breaking change の扱い

`Accept` ヘッダ分岐のような互換性影響を持つ変更は、README に "Breaking changes" セクションを設け、エスケープハッチ (`?raw=1` 等) を提供する。public 反映時はリリースノートでも明示する。
