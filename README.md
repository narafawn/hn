# hn → Qiita / Zenn / note 自動投稿

[Hacker News /newest](https://news.ycombinator.com/newest) を 1 分おきにクローリングして、伸びそうな記事を予測します。points が多い順に Qiita・Zenn・note へそれぞれ 1 日最大 5 件、記事を自動で書いて投稿します。1 つの HN 記事は 1 つのプラットフォームにしか投稿しないので、同じ記事が複数のサイトに載ることはありません。

## 構成

```mermaid
flowchart LR
  W[Cloudflare Worker<br>cron * * * * *] -- workflow_dispatch --> C[GitHub Actions: crawl]
  C -- newstories / item --> HN[(HN API)]
  C -- 予測 --> D[Gemini Decision 1<br>fallback: Gemini 3.5 Flash Lite]
  C -- 保存・既読管理 --> D1[(Cloudflare D1)]
  C -- 選ばれた 1 件 --> P[GitHub Actions: publish]
  P -- 記事作成 --> A[Antigravity Agent]
  P -- アイキャッチ Batch API --> I[Gemini 3.1 Flash Lite Image]
  P -- 画像 --> KV[(Cloudflare KV / R2)]
  KV -.配信.- W
  P -- 体裁チェック --> R[qiita-markdown gem / zenn-markdown-html]
  P -- 投稿 --> Q[Qiita API]
  P -- articles/*.md を push --> Z[Zenn Connect]
  P -- 編集 API + cookie --> N[note.com]
```

| 処理 | 内容 |
|---|---|
| 起動 | Cloudflare Worker の Cron Trigger（毎分）が `crawl.yml` を `workflow_dispatch` で起動します。GitHub の schedule は最短 5 分間隔なので、30 分おきの schedule は予備です |
| 予測 | `/newest` の最新 60 件のうち D1 にまだ無いものだけを予測します。予測には `gemini-decision-1` の score 型質問（points 帯 6 段階）と、フロントページに載るかの yes/no 質問を使います。結果は D1 の `items` テーブルに保存するので、同じアイテムを 2 回予測することはありません。失敗したときは `gemini-3.5-flash-lite` で予測します |
| 選定 | 毎分、HN フロントページの上位 60 件と予測上位 30 件の points・コメント数を取り直し、`score = max(実際の points, 初動スコア, 予測 points × 0.25 × 鮮度)` で並べます。初動スコアは、投稿から 3 時間以内にコメント 40 件以上か 150 points 以上になった記事に付きます（過去 14 日の実測では、2 時間以内にコメント 40 件の記事の約 54% が最終的に 300 points 超、約 72% が 150 points 超）。score が 300 以上の重要な記事が出たら、投稿時間帯（JST 7〜24 時）であればすぐ書き始めます。投稿はプラットフォームごとに 1 日最大 5 件、同じプラットフォームは 90 分以上あけ、今日の投稿が少ないプラットフォームから使います。選んだ記事は D1 上で投稿先を 1 つに予約するので、他のプラットフォームに回ることはありません。同じ URL の記事（再投稿など）も 14 日間は選びません |
| 記事作成 | Antigravity Agent が元記事・HN コメント・Google 検索で調べ、`article.md` と `meta.json` を書きます。必要なら元記事の画像や matplotlib のグラフも作ります |
| 体裁チェック | ① 自動修正（太字の内側の空白、`**「…」**です` のように描画されない太字、H1、見出しの空白、`:::note` と `:::message` の相互変換など）→ ② Lint（表の列数、コードブロックや `:::` ブロックの閉じ忘れ、見出しレベルの飛び、画像 URL、Zenn では HTML タグ）→ ③ 各プラットフォームの本物のレンダラー（Qiita は `qiita-markdown` gem、Zenn は `zenn-markdown-html`）で描画し、太字の数・記号の残り・崩れた表を検出します。問題が残っていればエージェントに差し戻します（最大 2 回）。それでも直らない記事は投稿しません |
| アイキャッチ | 最安の `gemini-3.1-flash-lite-image` を **Batch API**（通常の約半額）で生成します。publish の開始時に投入し、エージェントが記事を書いている間に生成させます。記事完成後に最大 5 分待っても終わっていなければ、画像なしで投稿し、後の crawl 実行で完成した画像を Qiita 記事の先頭に追記します（同期 API は使いません） |
| Zenn への投稿 | Zenn Connect（GitHub 連携）を使います。Front Matter（title / emoji / type / topics / published）付きの `articles/hn-item-<HN id>.md` を `main` に commit・push すると、Zenn が自動でデプロイします。publish ジョブだけが `contents: write` 権限を持ちます。Zenn では、アイキャッチ画像が間に合わなかった場合は付けません（記事の絵文字がヘッダーになるため） |
| note への投稿 | note には公式 API がないため、`_note_session_v5` cookie を使って editor.note.com と同じ内部 API を呼びます（下書き作成 → 画像を note にアップロード → `draft_save` → アイキャッチ → `PUT status: published`）。note で使えない書式は変換します。表は箇条書きに、`:::` ブロックは引用にし、mermaid は書かせません。公開に失敗した場合は下書きのまま残し、同じ記事を作り直しません（重複下書きを防ぐため） |
| 画像 | エージェントが作った画像とアイキャッチは Cloudflare KV に保存し、Worker の `https://hn-qiita.<subdomain>.workers.dev/i/...` から配信します。R2 を有効にした場合は、変数 `R2_BUCKET_NAME` を設定すると R2 に保存します |

## ステータスページ

`https://hn-qiita.<subdomain>.workers.dev/` に、Worker が D1 から生成するステータスページがあります（60 秒ごとに自動更新。JSON は `/api/status`）。

- **ヘルスチェック:** 毎分の起動（Worker → GitHub）、HN のダウンロード、points の予測、記事の投稿を「正常 / 注意 / 異常」で表示します
- **集計:** 最後のクロール、24 時間の実行回数・ダウンロード件数・予測件数、プラットフォームごとの今日の投稿数
- **グラフ:** 1 時間ごとのクロール回数（目安 60 回）と予測件数
- **予測の精度:** 投稿から 24 時間後の points と予測を比べた散布図、平均絶対誤差、順位相関、予測帯ごとの実績
- **一覧:** 投稿した記事（リンク・失敗理由）、最近の item、GitHub Actions の実行結果

ページは公開 URL ですが、表示するのは HN のタイトル・集計値・投稿 URL・エラーメッセージだけで、API キーや cookie は含みません。

## セットアップ

### 1. GitHub Secrets（Settings → Secrets and variables → Actions → Secrets）

| Name | 値 |
|---|---|
| `QIITA_API_KEY` | Qiita のアクセストークン（`read_qiita` と `write_qiita` スコープ）。`token1,token2` のようにカンマ区切りで複数アカウントを登録でき、記事ごとにランダムな 1 アカウントへ投稿します。1 日の上限（`MAX_POSTS_PER_DAY`）は全アカウントの合計で、重複チェックも全アカウントに対して行います。無効なトークンは飛ばします |
| `FREE_GEMINI_API_KEY` | Gemini API キー（予測と Antigravity に使用）。`key1,key2,key3` のようにカンマ区切りで複数登録でき、レート制限（429）・サーバーエラー・無効なキーのときは次のキーで即リトライします。Antigravity の記事作成は、作成を始めたキーで最後まで続けます |
| `GEMINI_KEY_FOR_IMAGE_GENERATION_ONLY` | 画像生成用の Gemini API キー |
| `CLOUDFLARE_GLOBAL_API_KEY` | Cloudflare Global API Key |
| `CLOUDFLARE_EMAIL` | Cloudflare アカウントのメールアドレス |
| `NOTE_SESSION_V5` | note.com にログインしたブラウザの cookie `_note_session_v5` の値（未設定なら note には投稿しない） |
| `YOUTUBE_OAUTH_JSON` | YouTube にアップロードする OAuth 情報（`client_id`・`client_secret`・`refresh_token` を含む JSON をそのまま。未設定なら動画は作らない） |
| `GH_DISPATCH_TOKEN` | Worker が workflow を起動するための GitHub fine-grained PAT（このリポジトリのみ、**Actions: Read and write**） |

### 2. Zenn の連携

[Zenn のデプロイ設定](https://zenn.dev/dashboard/deploys) で、このリポジトリ（`narafawn/hn`）とブランチ `main` を連携してください。`main` にブランチ保護を設定している場合は、`github-actions[bot]` が push できるようにしておいてください。

### 3. デフォルトブランチ

`workflow_dispatch` はデフォルトブランチ（`main`）にあるワークフローだけを起動できます。このブランチを `main` にマージしてください。

### 4. `setup` ワークフローを手動実行

Actions → setup → Run workflow を実行すると、次の処理が走ります。

- D1 `hn-qiita` と KV `hn-qiita-images` を作成し、スキーマを適用します
- Worker `hn-qiita` をデプロイし、毎分の cron を登録します
- `GH_DISPATCH_TOKEN` を Worker の secret に登録します

以上で、毎分クロールが動き始めます。

### 任意の設定（Variables）

| Name | 既定値 | 説明 |
|---|---|---|
| `MAX_POSTS_PER_DAY` | `5` | 1 日の最大投稿数（JST） |
| `MIN_SCORE` | `300` | 投稿する最低スコア。HN で 300 points を超えるのは 1 日 15 件ほど |
| `PREDICTION_WEIGHT` | `1` | 選定で予測 points に掛ける重み |
| `TEXT_MODEL_WEIGHT` | `1` | 1年分の投稿から学習したモデル（`data/text-model.json`：タイトルの単語・サイト・投稿時刻 → 点数）で Gemini の予測を補正する強さ。0 にすると下の旧方式 |
| `TEXT_MODEL_CALIBRATION` | `0.38` | 上の補正をしたときに掛ける係数（予測の目盛りを旧方式と揃える） |
| `PREDICTION_CALIBRATION` | `0.25` | 旧方式（`TEXT_MODEL_WEIGHT=0` かモデルがないとき）で掛ける係数 |
| `DOMAIN_PRIOR_WEIGHT` | `1` | 旧方式：サイトとタイトルの傾向（`data/domain-prior.json`）で補正する強さ |
| `BOOST_DOMAINS` / `BOOST_FACTOR` | 1年間の実績が高い AI 企業などのドメイン / `2` | 予測を何倍にするドメインの一覧（カンマ区切り）と倍率 |
| `ACTIVE_HOURS` | `7-24` | 投稿してよい時間帯（JST）。時間外に重要な記事が出たら、開始時刻に投稿します |
| `EARLY_COMMENTS` | `40` | 投稿から `EARLY_MAX_AGE_H`（3）時間以内にこのコメント数に達したら、points が少なくても重要とみなします |
| `EARLY_POINTS` | `150` | 同じく、この points に達したら重要とみなします |
| `WATCH_TOP` | `60` | 毎分チェックする HN フロントページの件数 |
| `MIN_POST_GAP_MIN` | `90` | 同じプラットフォームに続けて投稿するときの最短間隔（分）。記事の作成は常に1件ずつ |
| `DRY_RUN` | `false` | `true` にすると Qiita に投稿せず、記事を Artifact に保存するだけ |
| `QIITA_PRIVATE` | `false` | 限定共有で投稿 |
| `R2_BUCKET_NAME` | （空） | R2 を使う場合のバケット名 |
| `IMAGE_MODEL` | `gemini-3.1-flash-lite-image` | アイキャッチ（Batch API）と YouTube サムネイル（通常の generateContent）の画像モデル |
| `EYECATCH_WAIT_MIN` | `5` | 記事完成後にアイキャッチを待つ時間（分） |
| `GENERATE_EYECATCH` | `true` | `false` でアイキャッチを生成しない |
| `PLATFORMS` | `qiita,zenn,note` | 投稿先（例: `qiita,note`） |
| `ZENN_MAX_POSTS_PER_DAY` | `2` | Zenn の直近 24 時間の最大投稿数（Zenn 自体の上限がおよそ 24 時間で 2 件のため） |
| `ZENN_BRANCH` | `main` | Zenn Connect のデプロイ対象ブランチ |
| `ZENN_USERNAME` | （空） | ログやサマリーに Zenn 記事の URL を出すためのユーザー名 |
| `ZENN_PUBLISHED` | `true` | `false` にすると下書きとして push |
| `NOTE_MAX_POSTS_PER_DAY` | `5` | note の 1 日の最大投稿数（JST） |
| `NOTE_PUBLISH` | `true` | `false` にすると note は下書き保存だけ |

## 誤投稿・大量投稿の防止

| 仕組み | 内容 |
|---|---|
| 1 日の上限（D1） | プラットフォームごとに 1 日最大 5 件。作成中の記事も数に入れます |
| 1 日の上限（投稿先で確認） | 生成前と投稿直前の 2 回、Qiita・Zenn・note に今日の投稿数を直接問い合わせ、上限に達していれば投稿しません。D1 の記録が壊れていても止まります（Qiita は HN リンクを含む記事だけを数え、手動の記事は数えません。note は今日の公開記事をすべて数えます） |
| 重複の確認（投稿先で確認） | 同じ HN 記事が Qiita（本文の HN リンク）や Zenn（`articles/hn-item-<id>.md`）にすでにあれば投稿しません |
| 1 件ずつ | 記事の作成は常に 1 件ずつ。同じプラットフォームへの投稿は 90 分以上あけます |
| 予約 | 1 つの HN 記事は 1 つのプラットフォームにだけ予約されます。同じ URL も 14 日間は選びません |
| 自動リトライしない | 投稿 API はリトライしません。投稿処理の途中で失敗したもの、ジョブが途中で止まったものは、記事が公開済みの可能性があるので自動で再投稿しません |
| 投稿記録 | 投稿に成功したら、D1 への記録を最大 6 回リトライします |
| 止め方 | Variables の `DRY_RUN=true` で記事は作るが投稿しない状態に、Actions の crawl ワークフローを Disable すれば完全に停止します |

## ローカル実行

```bash
node src/main.js crawl
DRY_RUN=1 node src/main.js publish <HN item id> qiita
DRY_RUN=1 node src/main.js publish <HN item id> zenn
DRY_RUN=1 node src/main.js publish <HN item id> note
node src/main.js lint article.md zenn
npm test
```

描画確認には、Qiita 用に Ruby と `qiita-markdown` gem（`bundle install`）、Zenn 用に `zenn-markdown-html`（`npm ci`）を使います。

## 無料枠の目安

| モデル | 用途 | 使用量の目安 / 無料枠 |
|---|---|---|
| Gemini Decision 1 | 予測 | 新着 1〜3 件/分 → 約 2,000〜4,000 RPD / 10K RPD |
| Antigravity | 記事作成 | 1 記事あたり 1〜3 リクエスト × 最大 15 記事 → 最大 45 RPD / 100 RPD |
| Gemini 3.5 Flash Lite | 予測のフォールバック | 失敗時のみ |
| Gemini 3.1 Flash Lite Image（Batch） | アイキャッチ | 1 日最大 15 枚（Batch API で約半額） |

リポジトリが public なら、GitHub Actions の実行時間は無料です。private にすると毎分の実行で無料枠をすぐに使い切るので注意してください。

## YouTube 動画

もっとも重要な item（score 600 以上、HN の 1 日の上位 5 件ほど）だけを、1 日最大 2 件まで動画にします。記事（Qiita・Zenn・note）とは別枠なので、同じ item が記事と動画の両方になることがあります。

- Antigravity Agent が自分のサンドボックスで、元記事と HN のコメントを調べて台本を書きます。ナレーションは Gemini TTS（`gemini-3.8-flash-tts`、声は `Kore`）で作り、スライドと字幕を ffmpeg で結合して MP4 を作ります。
- サムネイルは `IMAGE_MODEL` で描きます（`src/thumbnail.js`）。まず `FALLBACK_MODEL` が短いキャッチコピーと主役のビジュアルを企画し、画像モデルがクリックされやすいデザインで描き、ffmpeg で 1280x720 の JPEG（2MB 未満）にします。失敗したときはエージェントが作った thumbnail.png を使います。
- できた動画は、Actions 上で ffprobe を使って解像度・長さ・音声トラックを確認します。問題があれば 1 回だけ Agent に直させます。
- 誤投稿防止のため、アップロード前に YouTube のチャンネルで今日の本数と重複（説明文の HN リンク）を確認します。アップロードは自動ではリトライしません。
- 動画は 1 本ずつ作り、4 時間以上あけます。投稿時間帯は記事と同じです。

| Variables | 既定値 | 内容 |
|---|---|---|
| `YOUTUBE_MAX_PER_DAY` | `2` | 1 日の最大本数 |
| `YOUTUBE_MIN_SCORE` | `600` | 動画にする最低スコア |
| `YOUTUBE_GAP_MIN` | `240` | 動画どうしの最短間隔（分） |
| `YOUTUBE_PRIVACY` | `public` | `public`・`unlisted`・`private` |
| `YOUTUBE_FORMAT` | `landscape` | `landscape`（16:9・2〜4 分）か `shorts`（9:16・60 秒未満） |
| `TTS_MODEL` / `TTS_VOICE` | `gemini-3.8-flash-tts` / `Kore` | ナレーションのモデルと声 |

注意: YouTube の API 審査（audit）を通っていない Google Cloud プロジェクトから API でアップロードした動画は、YouTube によって非公開にロックされることがあります。その場合はステータスページに「投稿済み（非公開）」と出るので、YouTube Studio で公開するか、プロジェクトの審査を申請してください。API の割り当ては 1 日 10,000 ユニットで、アップロード 1 本に約 1,600 ユニット使います。

## note についての注意

- note には公式の投稿 API がありません。内部 API の仕様が変わると投稿が失敗することがあります。失敗した記事は下書きに残るので、エディタから手動で公開できます。
- `_note_session_v5` は期限切れになることがあります（数週間〜数か月）。投稿が 401/403 で失敗するようになったら、ブラウザから新しい値をコピーして `NOTE_SESSION_V5` を更新してください。
- 自動投稿が note の利用規約やガイドラインに沿うかは、各自で確認してください。

## 予測モデルの作り直し

`data/text-model.json` は1年分の投稿（約37万件）から作っています。話題の移り変わりに合わせて、数か月に1度作り直してください。

```bash
node eval/fetch-stories.mjs 365
node eval/text-model.mjs
```

1つ目で `out/eval/stories-365d.json` を取得し（約5分）、2つ目で `data/text-model.json` を書き出します。commit して push すれば次の crawl から使われます。

