// Article generation with the Antigravity agent, image hosting on Cloudflare, and Qiita / Zenn formatting checks.
import { createHash } from 'node:crypto';
import { putImage } from './cloudflare.js';
import { config, sleep } from './config.js';
import { deleteEnvironment, downloadEnvFile, getImageBatch, runAgent, submitImageBatch } from './gemini.js';
import { domainOf, hnUrl } from './hn.js';
import { autofix, hnMentions, lint, renderCheck, replaceHnMentions } from './lint.js';

const QIITA_RULES = `
## Qiita Markdown のルール（厳守。https://github.com/increments/qiita-markdown 準拠）
- タイトルは本文に書かない。本文の見出しは \`## \` から始め、レベルを飛ばさない（## → ### → ####）。
- 太字は \`**太字**\`。記号の内側に空白を入れない（\`** 太字 **\` は NG）。
- 太字の内側の先頭・末尾に括弧や句読点を置かない（\`**「重要」**です\` は描画されない → \`「**重要**」です\` と書く）。
- 太字の中にインラインコードやリンクを入れない（\`**\\\`code\\\`**\` は NG）。
- 見出し・表・コードブロック・\`:::note\` の前後には空行を入れる。
- 表はヘッダー行・区切り行（\`|---|---|\`）・各行の列数を必ず揃える。セル内の \`|\` は \`\\|\` とエスケープ。
- コードブロックは \`\`\`言語名 で開始し必ず閉じる。ファイル名付きは \`\`\`python:main.py\` の形式。
- 補足ボックスは \`:::note info\` / \`:::note warn\` / \`:::note alert\` で開始し \`:::\` で閉じる。
- 図解には Qiita が対応している \`\`\`mermaid コードブロックを積極的に使ってよい（構文エラーに注意）。
- 数式は \`$...$\` / \`$$...$$\`。脚注は \`[^1]\`。
- 画像は \`![説明](images/ファイル名.png)\` の相対パスで書く（後で公開 URL に置き換える）。
- HTML タグ（script/iframe/style）は使わない。
`;

const ZENN_RULES = `
## Zenn Markdown のルール（厳守。https://zenn.dev/zenn/articles/markdown-guide 準拠）
- タイトル・Front Matter は本文に書かない（別ファイルの meta.json に書く）。本文の見出しは \`## \` から始め、レベルを飛ばさない（## → ### → ####）。
- 太字は \`**太字**\`。記号の内側に空白を入れない（\`** 太字 **\` は NG）。
- 太字の内側の先頭・末尾に括弧や句読点を置かない（\`**「重要」**です\` は描画されない → \`「**重要**」です\` と書く）。
- 太字の中にインラインコードやリンクを入れない（\`**\\\`code\\\`**\` は NG）。
- **HTML タグは一切使えない**（\`<strong>\` \`<br>\` \`<details>\` などはそのまま文字として表示される）。
- 見出し・表・コードブロック・\`:::\` ブロックの前後には空行を入れる。
- 表はヘッダー行・区切り行（\`|---|---|\`）・各行の列数を必ず揃える。セル内の \`|\` は \`\\|\` とエスケープ。
- コードブロックは \`\`\`言語名 で開始し必ず閉じる。ファイル名付きは \`\`\`js:main.js\` の形式。差分は \`\`\`diff js\`。
- 補足ボックスは \`:::message\`（情報）/ \`:::message alert\`（警告）で開始し \`:::\` で閉じる。Qiita の \`:::note\` は使えない。
- 折りたたみは \`:::details タイトル\` 〜 \`:::\`。
- 図解には Zenn が対応している \`\`\`mermaid コードブロックを使ってよい（構文エラーに注意）。
- 数式は \`$...$\` / \`$$...$$\`。脚注は \`[^1]\`。
- リンクカードにしたい URL は単独の行に置く。
- 画像は \`![説明](images/ファイル名.png)\` の相対パスで書く（後で公開 URL に置き換える）。
`;

const NOTE_RULES = `
## note の書式ルール（厳守。note のエディタで表示できるものだけを使う）
- タイトルは本文に書かない。見出しは \`## \`（大見出し）と \`### \`（小見出し）の 2 段階だけ。
- 太字は \`**太字**\`。記号の内側に空白を入れない。太字の内側の先頭・末尾に括弧や句読点を置かない（\`「**重要**」です\` と書く）。
- 使えるもの: 段落、太字、リンク、箇条書き・番号付きリスト、引用（\`> \`）、コードブロック、区切り線（\`---\`）、画像。
- **表は使えない**（note では崩れる）。比較は箇条書きで「項目: 内容」の形にする。
- **mermaid 図は使えない**。図解が必要なら Python などで画像を作るか、箇条書きで説明する。
- \`:::\` ブロックや HTML タグは使わない。補足や注意は引用（\`> \`）か太字で表現する。
- コードブロックは \`\`\`言語名 で開始し必ず閉じる。
- 画像は \`![説明](images/ファイル名.png)\` の相対パスで書く（説明はキャプションとして表示される）。
`;

const PLATFORM = {
  qiita: {
    name: 'Qiita',
    rules: QIITA_RULES,
    goal: 'Qiita で毎回トレンド 1 位を取り、1000 いいね・100 万 PV を叩き出す',
    callout: '`:::note info`',
    meta: `- workspace/meta.json : {"title": "記事タイトル", "tags": ["タグ1", "タグ2", ...], "images": ["images/xxx.png", ...]}
  - tags は Qiita で人気のある既存タグを 3〜5 個（例: Python, JavaScript, AI, 機械学習, セキュリティ, Linux, Rust, Go, 初心者, 個人開発 など）。空白を含めない。`,
  },
  note: {
    name: 'note',
    rules: NOTE_RULES,
    goal: 'note で毎回急上昇ランキング 1 位を取り、1000 スキ・100 万 PV を叩き出す',
    callout: '引用（`> `）',
    audience: 'note の読者はエンジニア以外のビジネスパーソンやテクノロジーに関心のある一般読者も多いので、専門用語は噛み砕き、「なぜ自分に関係あるのか」「仕事や生活がどう変わるのか」を物語として伝える。',
    meta: `- workspace/meta.json : {"title": "記事タイトル", "tags": ["ハッシュタグ1", ...], "images": ["images/xxx.png", ...]}
  - tags は note でよく使われるハッシュタグを 3〜5 個（# は付けない。空白・ピリオドを含めない。例: AI, テクノロジー, 生成AI, エンジニア, プログラミング, 海外ニュース）。`,
  },
  zenn: {
    name: 'Zenn',
    rules: ZENN_RULES,
    goal: 'Zenn で毎回トレンド 1 位を取り、1000 いいね・100 万 PV を叩き出す',
    callout: '`:::message`',
    meta: `- workspace/meta.json : {"title": "記事タイトル（60 文字以内）", "emoji": "記事を象徴する絵文字 1 つ", "topics": ["topic1", ...], "images": ["images/xxx.png", ...]}
  - topics は Zenn で人気のある既存トピックを 3〜5 個。英小文字と数字のみ（例: linux, ubuntu, python, javascript, typescript, rust, go, ai, llm, security, aws, githubactions）。`,
  },
};

function articlePrompt(story, extra, platform) {
  const P = PLATFORM[platform];
  return `あなたは ${P.goal}日本のトップテックライターです。
海外の開発者コミュニティで話題になりつつある次のニュースについて、日本の読者に向けた ${P.name} 記事を日本語で書いてください。
${P.audience || '読者は日本のエンジニア。'}

# 元ネタ
- タイトル: ${story.title}
- 元記事 URL: ${story.url || '(なし。議論スレッド上のテキスト投稿)'}
- 議論スレッド: ${hnUrl(story.id)}
- 議論のコメント API（JSON）: https://hn.algolia.com/api/v1/items/${story.id}
${story.text ? `- 投稿本文(HTML): ${story.text.slice(0, 3000)}` : ''}
${extra}

# 手順
1. 元記事を必ず実際に読み、議論スレッドのコメント（API の JSON）も読んで、議論の論点・賛否・有益な補足を把握する。
2. 必要に応じて Google 検索で背景・関連技術・公式ドキュメント・最新情報を調べ、事実を確認する。推測や捏造は禁止。数値・引用は出典があるものだけ使う。
3. 記事を書き、ファイルに保存する（下記「出力」）。
4. 保存後、自分で article.md を読み返し、下記ルールに違反していないか・Markdown が崩れていないかを確認して修正する。

# バズる記事の要件
- タイトル: 32〜60 文字程度。具体的なベネフィット・数字・意外性で「読まずにいられない」ものにする。ただし内容と乖離した釣りタイトルは禁止。
- 冒頭: 1〜3 行で「なぜ今これを読むべきか」を示し、直後に ${P.callout} ブロックで「この記事でわかること / 3 行まとめ」を置く。
- 構成例: はじめに → 何が起きたのか → 技術的なポイントの解説（図解・コード・表で噛み砕く） → 海外の開発者コミュニティでの議論（海外エンジニアの本音、賛否両論を翻訳・要約） → 日本のエンジニアにとっての意味・実務への活かし方 → 実際に試す手順（あれば） → まとめ → 参考リンク。
- 専門用語は初出で一言説明し、初心者にも上級者にも価値があるようにする。読みやすさのため、1 段落は短く、箇条書き・表・図を適度に使う。
- 試せるものはコマンドやコード例を載せる（動作が確かなものだけ）。
- 分量: 本文 6000〜12000 文字程度。
- 「Hacker News」「HN」という名前はタイトル・本文・見出し・画像・キャプションのどこにも書かない（「海外の開発者コミュニティ」「海外のエンジニアたち」などと言い換える。元の投稿タイトルの「Show HN:」なども付けない）。points 数やランキングにも触れない。
- 末尾の「参考リンク」に元記事・議論スレッド（リンクの文字は「海外コミュニティでの議論」）・調べた出典を必ず載せる。元記事の内容を丸写しせず、引用は短く引用記法 (>) で出典を明記する。
- 文体: です・ます調。過度な絵文字・煽り表現は控えめに。

# 画像
- 理解を大きく助ける場合のみ、元記事の画像・グラフを workspace/images/ にダウンロードして使ってよい（直後の行に「出典: [サイト名](URL)」を必ず書く）。
- データがあれば Python (matplotlib) でグラフを作って workspace/images/ に PNG 保存してもよい。日本語フォントが無い環境では文字化けするので、グラフ内のラベルは英語にする。
- 画像は 0〜4 枚。1 枚 5MB 以下の png / jpg / gif / webp。
${P.rules}
# 出力（必ずこのファイル名で保存）
- workspace/article.md : 記事本文（Markdown。タイトルは含めない）
${P.meta}
  - images には article.md で参照した画像ファイルのパスをすべて列挙する。

最後に、保存したファイルのパス一覧だけを短く返答してください。`;
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };

async function fetchOutputs(environmentId) {
  const md = (await downloadEnvFile(environmentId, 'workspace/article.md')).toString('utf8');
  let meta = {};
  try {
    meta = JSON.parse((await downloadEnvFile(environmentId, 'workspace/meta.json')).toString('utf8'));
  } catch (e) {
    console.warn(`meta.json unavailable: ${e.message}`);
  }
  return { md, meta };
}

/** Replace relative image paths with R2 URLs. Unresolvable images are removed. */
async function hostImages(md, meta, environmentId, storyId) {
  const refs = new Set([...md.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]).filter((s) => !/^https?:/.test(s)));
  for (const ref of refs) {
    const clean = ref.replace(/^\.?\//, '').replace(/^workspace\//, '');
    const ext = (clean.split('.').pop() || '').toLowerCase();
    try {
      if (!MIME[ext]) throw new Error(`unsupported image type ${ext}`);
      const bytes = await downloadEnvFile(environmentId, `workspace/${clean}`);
      if (bytes.length > 10 * 1024 * 1024) throw new Error('image too large');
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
      const url = await putImage(`hn/${storyId}/${hash}.${ext}`, bytes, MIME[ext]);
      md = md.split(`](${ref}`).join(`](${url}`);
      console.log(`image ${ref} -> ${url}`);
    } catch (e) {
      console.warn(`image ${ref} dropped: ${e.message}`);
      md = md.replace(new RegExp(`^.*!\\[[^\\]]*\\]\\(${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^)]*\\).*\\n?`, 'm'), '');
    }
  }
  return md;
}

// ----------------------------------------------------------- eyecatch
// Generated with the cheapest image model through the Batch API (about half price). The batch is submitted
// before the agent starts, so it usually finishes while the article is being written.

/** Submit the eyecatch batch for a story. Returns the batch name or null. */
export async function startEyecatch(story) {
  if (!config.generateEyecatch || !config.imageKey) return null;
  try {
    const prompt = `Editorial header illustration for a Japanese tech blog article about this tech news story: "${story.title.replace(/^(Show|Ask|Launch|Tell) HN:\s*/i, '')}"${story.url ? ` (${domainOf(story.url)})` : ''}. `
      + 'Symbolic, abstract, clean modern flat design, vivid but tasteful colors, wide 16:9 composition. No text, no letters, no logos, no watermark.';
    const name = await submitImageBatch(prompt, { displayName: `hn-${story.id}` });
    console.log(`eyecatch batch submitted: ${name}`);
    return name;
  } catch (e) {
    console.warn(`eyecatch batch not submitted: ${e.message}`);
    return null;
  }
}

/** Upload a finished eyecatch and return the Markdown line. */
export async function eyecatchLine(storyId, image) {
  const ext = image.mimeType.includes('jpeg') ? 'jpg' : image.mimeType.includes('webp') ? 'webp' : 'png';
  const url = await putImage(`hn/${storyId}/eyecatch.${ext}`, image.bytes, image.mimeType);
  return `![アイキャッチ](${url})`;
}

/** Poll the batch for up to `minutes`. Returns the image, 'pending' or null (failed). */
async function waitEyecatch(name, minutes) {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const r = await getImageBatch(name).catch((e) => ({ state: 'pending', error: e.message }));
    if (r.state === 'done') return r.image;
    if (r.state === 'failed') {
      console.warn(`eyecatch batch failed: ${r.error}`);
      return null;
    }
    if (Date.now() > deadline) return 'pending';
    await sleep(20_000);
  }
}

function check(md, platform, { beforeHosting = false } = {}) {
  // Before hosting, images still point at the agent's workspace (images/x.png); they are uploaded later.
  const problems = lint(md, platform, { allowRelativeImages: beforeHosting });
  const rendered = renderCheck(md, platform);
  if (rendered) problems.push(...rendered.problems);
  return problems;
}

const titleProblems = (meta) => (hnMentions(meta?.title).length
  ? [`meta.json のタイトルに「Hacker News」「HN」を入れない（言い換えるか削る）: ${meta.title}`] : []);

function normalizeZennTopics(topics) {
  const list = (Array.isArray(topics) ? topics : []).map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30)).filter((t) => t && !/^(hackernews|hn)$/.test(t));
  const uniq = [...new Set(list)].slice(0, 5);
  if (!uniq.length) uniq.push('tech');
  return uniq;
}

function normalizeEmoji(e) {
  const m = String(e || '').match(/\p{Extended_Pictographic}(\uFE0F|\u200D\p{Extended_Pictographic})*/u);
  return m ? m[0] : '📰';
}

function normalizeTags(tags) {
  const list = (Array.isArray(tags) ? tags : []).map((t) => String(typeof t === 'object' ? t.name : t).replace(/\s+/g, '').slice(0, 32)).filter((t) => t && !/^(hackernews|hn|ハッカーニュース)$/i.test(t));
  const uniq = [...new Set(list)].slice(0, 5);
  if (!uniq.length) uniq.push('技術ニュース');
  return uniq;
}

/**
 * Generate a ready-to-post article for a platform ('qiita' | 'zenn').
 * Returns { title, body, tags, emoji, pendingEyecatch }.
 */
export async function generateArticle(story, { extra = '', eyecatchBatch = null, platform = 'qiita' } = {}) {
  const P = PLATFORM[platform];
  if (!P) throw new Error(`unknown platform ${platform}`);
  let run = await runAgent(articlePrompt(story, extra, platform));
  try {
    return await finishArticle(story, run, { eyecatchBatch, platform, P });
  } finally {
    await deleteEnvironment(run.environmentId); // all files are downloaded (or the run failed)
  }
}

async function finishArticle(story, run, { eyecatchBatch, platform, P }) {
  let out;
  try {
    out = await fetchOutputs(run.environmentId);
  } catch (e) {
    console.warn(`could not download article (${e.message}); asking the agent to save again`);
    run = await runAgent('workspace/article.md と workspace/meta.json が見つかりません。指示どおりのパスに保存し直してください。', { environmentId: run.environmentId, previousId: run.id });
    out = await fetchOutputs(run.environmentId);
  }

  let md = autofix(out.md, platform);
  let problems = [...check(md, platform, { beforeHosting: true }), ...titleProblems(out.meta)];
  for (let round = 0; problems.length && round < config.fixRounds; round++) {
    console.log(`formatting problems (round ${round + 1}):\n- ${problems.join('\n- ')}`);
    run = await runAgent(
      `workspace/article.md と workspace/meta.json を ${P.name} で表示確認したところ、次の問題が見つかりました。すべて修正して同じパスに上書き保存してください（画像の相対パスはそのままでよい）。\n\n- ${problems.join('\n- ')}\n${P.rules}`,
      { environmentId: run.environmentId, previousId: run.id },
    );
    out = await fetchOutputs(run.environmentId).catch(() => out);
    md = autofix(out.md, platform);
    problems = [...check(md, platform, { beforeHosting: true }), ...titleProblems(out.meta)];
  }

  md = await hostImages(md, out.meta, run.environmentId, story.id);
  let pendingEyecatch = null;
  let eyecatchImage = null;
  if (eyecatchBatch) {
    const img = await waitEyecatch(eyecatchBatch, config.eyecatchWaitMin);
    // Qiita: attached later by the crawl job. Zenn: skipped (the article emoji is its header).
    // note: uploaded to note's own eyecatch slot instead of the body.
    if (img === 'pending') pendingEyecatch = platform === 'qiita' ? eyecatchBatch : null;
    else if (img && platform === 'note') eyecatchImage = img;
    else if (img) md = `${await eyecatchLine(story.id, img).catch(() => '')}\n\n${md}`;
  }
  md = autofix(md, platform);
  if (!/news\.ycombinator\.com\/item\?id=/.test(md)) md += `\n## 参考リンク\n\n- [海外コミュニティでの議論](${hnUrl(story.id)})\n`;
  if (hnMentions(md).length) {
    console.warn(`replacing remaining Hacker News mentions: ${hnMentions(md).map((m) => `L${m.line} ${m.text}`).join('; ')}`);
    md = replaceHnMentions(md);
  }

  const final = check(md, platform).filter((p) => !p.includes('本文が短すぎる'));
  if (final.length) throw new Error(`Article still has formatting problems:\n- ${final.join('\n- ')}`);

  const title = replaceHnMentions(String(out.meta.title || story.title)).replace(/\s+/g, ' ').trim().slice(0, platform === 'zenn' ? 70 : 255);
  const tags = platform === 'zenn' ? normalizeZennTopics(out.meta.topics || out.meta.tags) : normalizeTags(out.meta.tags);
  return { title, body: md, tags, emoji: normalizeEmoji(out.meta.emoji), pendingEyecatch, eyecatchImage };
}
