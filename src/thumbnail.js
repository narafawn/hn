// YouTube thumbnail made with the Gemini image model (config.imageModel).
// Step 1: a text model plans the thumbnail (short hook + one strong visual) from the video title and story.
// Step 2: the image model draws it. Step 3: ffmpeg scales it to the exact size and keeps it under YouTube's 2 MB limit.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { generateImage, generateJson } from './gemini.js';
import { hnMentions } from './lint.js';

const SIZES = { landscape: { w: 1280, h: 720, ratio: '16:9' }, shorts: { w: 1080, h: 1920, ratio: '9:16' } };
const MAX_BYTES = 2_000_000;

const PLAN_SCHEMA = {
  type: 'OBJECT',
  properties: {
    hook: { type: 'STRING', description: '画面に大きく載せる日本語キャッチコピー（4〜10 文字）' },
    sub: { type: 'STRING', description: '小さめの補足テキスト（英数字の製品名や数字など、12 文字以内。不要なら空）' },
    visual: { type: 'STRING', description: 'Main visual in English: one concrete subject, its emotion/action, and the background' },
    colors: { type: 'STRING', description: 'Two or three bold colors in English, e.g. "yellow text on deep red, black outline"' },
  },
  required: ['hook', 'sub', 'visual', 'colors'],
};

export function planPrompt(story, title) {
  return `あなたは登録者数百万人の日本の YouTube テック系チャンネルでサムネイルを担当するデザイナーです。
次の動画のサムネイルを企画してください。スマホの小さな画面でも一瞬で目に留まり、思わずタップしたくなるものにします。

動画タイトル: ${title}
元記事タイトル: ${story.title}
元記事 URL: ${story.url || ''}

条件:
- hook: 4〜10 文字の日本語。驚き・損得・危機感・意外性のどれか 1 つを強く打ち出す（例:「AIが嘘をつく」「無料で使える」「全部消えた」）。動画の内容と違うこと・誇張しすぎた嘘は禁止。
- sub: 製品名・数字など一目で分かる短い補足（任意）。
- visual: 主役は 1 つだけ。感情が伝わる表情の人物（実在の人物・有名人ではない架空の人物）か、内容を象徴する大きな物体。背景はシンプルに。
- 毎回「驚いた若い男性」にしない。内容に合わせて人物・物体・構図・配色を変える（例: 警告標識、壊れたサーバー、札束、巨大なチップ、喜ぶ女性エンジニア）。
- 実在の企業ロゴ・商標・実在人物の顔は使わない。
- 「Hacker News」「HN」という言葉はどこにも使わない。`;
}

export function imagePrompt(plan, { ratio }) {
  const sub = plan.sub ? ` Smaller secondary label: "${plan.sub}".` : '';
  return `A YouTube thumbnail in the style of top Japanese tech channels with millions of views, aspect ratio ${ratio}.
Huge, ultra-bold Japanese headline text: "${plan.hook}" — exactly these characters, spelled correctly, heavy gothic font, thick white or black outline and drop shadow, covering about 40% of the frame, readable on a small phone screen.${sub}
Main visual: ${plan.visual}. One clear focal subject, large and close-up, dramatic lighting, high contrast, slightly exaggerated emotion.
Colors: ${plan.colors}. Saturated, punchy, clean background with depth; nothing small or cluttered.
Layout: text on one side, subject on the other, rule of thirds, no overlap of text with the subject's face. Leave the bottom-right corner as plain background.
Do not include: any other text, timestamps, progress bars, play buttons or any video-player UI, watermarks, real company logos or trademarks, real people, UI screenshots full of small text, the words "Hacker News" or "HN".`;
}

/** Scale/crop to the exact size and encode as JPEG under 2 MB. Returns { bytes, mimeType }. */
function toThumbnail(image, { w, h }) {
  const dir = mkdtempSync(join(tmpdir(), 'thumb-'));
  const src = join(dir, 'src');
  writeFileSync(src, image.bytes);
  for (const q of [2, 4, 6, 9]) {
    const out = join(dir, `q${q}.jpg`);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`,
      '-q:v', String(q), '-frames:v', '1', out]);
    const bytes = readFileSync(out);
    if (bytes.length < MAX_BYTES) return { bytes, mimeType: 'image/jpeg' };
  }
  throw new Error('thumbnail stays over 2 MB');
}

/** Make a thumbnail for the video. Returns { bytes, mimeType, plan }. Throws on failure (the caller falls back). */
export async function generateThumbnail(story, title, { format = config.youtubeFormat } = {}) {
  const size = SIZES[format] || SIZES.landscape;
  const plan = await generateJson(config.fallbackModel, planPrompt(story, title), PLAN_SCHEMA);
  for (const k of ['hook', 'sub', 'visual']) if (hnMentions(plan[k] || '').length) plan[k] = '';
  if (!plan.hook) throw new Error('thumbnail plan has no hook');
  const image = await generateImage(imagePrompt(plan, size), { aspectRatio: size.ratio });
  try {
    return { ...toThumbnail(image, size), plan };
  } catch (e) {
    if (/ENOENT/.test(e.message) && image.bytes.length < MAX_BYTES) return { ...image, plan }; // no ffmpeg: send as is
    throw e;
  }
}
