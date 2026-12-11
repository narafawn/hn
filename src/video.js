// YouTube video made by the Antigravity agent in its sandbox (ffmpeg, Chrome, Python and a Gemini
// key are available there): research -> script -> Gemini TTS narration -> slides -> MP4 + thumbnail.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { deleteEnvironment, downloadEnvFile, runAgent } from './gemini.js';
import { domainOf, hnUrl } from './hn.js';
import { hnMentions, replaceHnMentions } from './lint.js';
import { generateThumbnail } from './thumbnail.js';

const FORMATS = {
  landscape: { w: 1920, h: 1080, min: 90, max: 300, label: '横長 16:9（1920x1080）、長さ 2〜4 分', thumb: '1280x720' },
  shorts: { w: 1080, h: 1920, min: 20, max: 59, label: '縦長 9:16（1080x1920）の YouTube ショート、長さ 45〜58 秒', thumb: '1080x1920' },
};

export function videoPrompt(story, format = config.youtubeFormat) {
  const f = FORMATS[format] || FORMATS.landscape;
  const text = (story.text || '').replace(/<[^>]+>/g, ' ').slice(0, 1500);
  return `あなたは日本の人気テック系 YouTube チャンネルの構成作家・映像編集者です。
海外の開発者コミュニティで今いちばん話題のニュースを、日本の視聴者向けの解説動画にしてください。目標は再生数 100 万回・高評価 1 万件です。

## 元ネタ
- タイトル: ${story.title}
- URL: ${story.url || '(なし: 議論スレッド上のテキスト投稿)'}${story.url ? `（${domainOf(story.url)}）` : ''}
- 議論スレッド: ${hnUrl(story.id)}（コメント ${story.descendants ?? '?'} 件）
${text ? `- 本文: ${text}\n` : ''}
## 手順（すべてサンドボックスで実行し、ファイルは workspace/ に保存）
1. 元記事と議論スレッドのコメント（https://hn.algolia.com/api/v1/items/${story.id}）を読み、事実を確認する。推測で数字を作らない。
2. 台本を作る: 冒頭 5 秒で「なぜ今これが重要か」を言い切るフック → 背景 → 何が起きたか → 技術的なポイント → 海外の開発者コミュニティでの賛否・議論 → 日本の開発者への影響 → まとめ。話し言葉の自然な日本語。専門用語は一言で補足する。
3. ナレーション: 環境変数 GEMINI_API_KEY で Gemini API の TTS を使う。
   - POST https://generativelanguage.googleapis.com/v1beta/models/${config.ttsModel}:generateContent （ヘッダー x-goog-api-key）
   - body: {"contents":[{"parts":[{"text":"<話し方の指示>: <台本>"}]}],"generationConfig":{"responseModalities":["AUDIO"],"speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":"${config.ttsVoice}"}}}}}
   - 応答の inlineData は 24kHz・16bit・モノラルの PCM（または WAV）。シーンごとに生成して長さを ffprobe で測り、映像の尺をナレーションに合わせる。429 のときは待ってリトライ。
4. 映像: ${f.label}。シーンごとにスライドを作る（大きな見出し・要点 3 つまで・図解やグラフ。グラフは matplotlib などで実データから作る）。
   - 日本語フォントはサンドボックスに無いので、Noto Sans JP（https://github.com/google/fonts/raw/main/ofl/notosansjp/NotoSansJP%5Bwght%5D.ttf）をダウンロードして使う。豆腐（□）が出ていないか、必ず画像を目視確認する。
   - HTML + google-chrome --headless --screenshot で作るか、Pillow で描く。暗めの背景に高コントラストの文字、余白を広く。
   - ナレーションの字幕を画面下部に焼き込む（1 行 25 文字以内、読みやすい縁取り）。
   - ゆっくりしたズームやフェードで単調にしない。BGM は入れない。
   - 元記事のロゴ・画像を使う場合は出典を画面に小さく表示する。人物の顔写真や他人の動画は使わない。
5. ffmpeg で結合: H.264（yuv420p）+ AAC、${f.w}x${f.h}、30fps、長さ ${f.min}〜${f.max} 秒、-movflags +faststart。workspace/video.mp4 に保存。最後に ffprobe で解像度・長さ・音声トラックを確認する。
6. サムネイル: workspace/thumbnail.png（${f.thumb}、2MB 未満）。大きく太い日本語 10 文字前後のキャッチコピー + 内容が一目で分かる図。
7. workspace/youtube.json に保存:
   {"title": "検索されやすく思わずクリックしたくなる日本語タイトル（60 文字以内・誇張や嘘は禁止）",
    "description": "動画の要約（3〜5 行）+ 目次（00:00 形式のチャプター、最初は 00:00）+ 出典（元記事 URL と「海外コミュニティでの議論: ${hnUrl(story.id)}」）+ ハッシュタグ 3 つ",
    "tags": ["日本語・英語のタグ 10 個まで"]}

## 守ること
- 「Hacker News」「HN」という名前は、タイトル・説明文・ナレーション・スライド・字幕・サムネイル・タグのどこにも出さない（「海外の開発者コミュニティ」「海外のエンジニアたち」などと言い換える）。points 数やランキングにも触れない。出典欄の URL はそのままでよい。
- 事実と意見を区別し、誤情報を入れない。元記事に無いことは「〜とみられる」などと明示する。
- 煽りすぎるタイトルや、内容と違うサムネイルにしない。
- video.mp4・thumbnail.png・youtube.json の 3 つがそろうまで終わらないこと。

最後に、保存したファイルの一覧と動画の長さだけを短く返答してください。`;
}

/** Inspect a video with ffprobe (available on GitHub's ubuntu runners). Returns problems (empty = OK). */
export function checkVideo(bytes, format = config.youtubeFormat) {
  const f = FORMATS[format] || FORMATS.landscape;
  const problems = [];
  if (bytes.length < 200_000) problems.push(`video.mp4 is only ${bytes.length} bytes`);
  let info;
  try {
    const file = join(mkdtempSync(join(tmpdir(), 'video-')), 'video.mp4');
    writeFileSync(file, bytes);
    info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }));
  } catch (e) {
    if (/ENOENT/.test(e.message)) return problems; // no ffprobe locally: rely on the agent's own check
    return [...problems, `ffprobe failed: ${e.message.slice(0, 200)}`];
  }
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');
  const dur = Number(info.format.duration);
  if (!v) problems.push('no video stream');
  else if (v.width !== f.w || v.height !== f.h) problems.push(`resolution is ${v.width}x${v.height}, expected ${f.w}x${f.h}`);
  if (!a) problems.push('no audio track (narration missing)');
  if (!(dur >= f.min && dur <= f.max)) problems.push(`duration ${Math.round(dur)} s, expected ${f.min}-${f.max} s`);
  return problems;
}

async function fetchVideoOutputs(envId) {
  const video = await downloadEnvFile(envId, 'workspace/video.mp4');
  const meta = JSON.parse((await downloadEnvFile(envId, 'workspace/youtube.json')).toString('utf8'));
  let thumbnail = null;
  try { thumbnail = await downloadEnvFile(envId, 'workspace/thumbnail.png'); } catch (e) { console.warn(`thumbnail: ${e.message}`); }
  return { video, meta, thumbnail };
}

/** Run the agent until it produced a valid video, then draw the thumbnail with the image model.
 * Returns { video, thumbnail: { bytes, mimeType } | null, title, description, tags }. */
export async function generateVideo(story, { format = config.youtubeFormat } = {}) {
  const first = await runAgent(videoPrompt(story, format), { timeoutMin: config.videoTimeoutMin });
  let v;
  try {
    v = await finishVideo(story, first, format);
  } finally {
    await deleteEnvironment(first.environmentId); // the video and thumbnail are in memory by now
  }
  try {
    const t = await generateThumbnail(story, v.title, { format });
    console.log(`thumbnail by ${config.imageModel}: ${JSON.stringify(t.plan)}`);
    v.thumbnail = { bytes: t.bytes, mimeType: t.mimeType };
  } catch (e) {
    console.warn(`::warning::thumbnail generation failed, using the agent's: ${e.message.slice(0, 300)}`);
  }
  return v;
}

async function finishVideo(story, run, format) {
  for (let round = 0; ; round++) {
    let out;
    let problems;
    try {
      out = await fetchVideoOutputs(run.environmentId);
      problems = checkVideo(out.video, format);
      if (!out.meta.title) problems.push('youtube.json has no title');
      const named = [...hnMentions(out.meta.title), ...hnMentions(out.meta.description), ...hnMentions((out.meta.tags || []).join('\n'))];
      if (named.length) problems.push(`youtube.json のタイトル・説明文・タグに「${named.map((m) => m.text).join(', ')}」がある。Hacker News / HN という名前は使わない（ナレーション・スライド・サムネイルも同様に確認して直す）`);
    } catch (e) {
      problems = [`出力ファイルが読めません: ${e.message.slice(0, 200)}`];
    }
    if (!problems.length) {
      let description = replaceHnMentions(out.meta.description || '');
      if (!description.includes(hnUrl(story.id))) description += `\n\n出典: ${story.url || ''}\n海外コミュニティでの議論: ${hnUrl(story.id)}`;
      const tags = (out.meta.tags || []).filter((t) => !hnMentions(t).length && !/^hackernews$/i.test(String(t).replace(/\s/g, '')));
      return { video: out.video, thumbnail: out.thumbnail && { bytes: out.thumbnail, mimeType: 'image/png' }, title: replaceHnMentions(out.meta.title), description, tags };
    }
    if (round >= 1) throw new Error(`video check failed: ${problems.join('; ')}`);
    console.warn(`video problems, asking the agent to fix: ${problems.join('; ')}`);
    run = await runAgent(`作成した動画に次の問題があります。修正して workspace/video.mp4・thumbnail.png・youtube.json を保存し直してください。\n- ${problems.join('\n- ')}`,
      { environmentId: run.environmentId, previousId: run.id, timeoutMin: config.videoTimeoutMin });
  }
}
