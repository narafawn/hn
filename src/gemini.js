// Gemini API client: Decisions API, generateContent, Interactions API (Antigravity agent).
import { config, fetchRetry, json, need, sleep } from './config.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

async function call(path, body, { key = config.geminiKey, method = 'POST', timeoutMs } = {}) {
  need('geminiKey');
  const res = await fetchRetry(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: body ? JSON.stringify(body) : undefined,
    timeoutMs,
  }, { label: `gemini ${path}` });
  return json(res, `gemini ${path}`);
}

// ---------------------------------------------------------------- Decisions
export async function decide(input, questions, model = config.decisionModel) {
  return call('/decisions', { model, input, questions });
}

// ---------------------------------------------------------- generateContent
export async function generateJson(model, prompt, schema) {
  const res = await call(`/models/${model}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2 },
  });
  const text = res.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(text);
}

// ---------------------------------------------------- Image (Batch API)
// The Batch API costs about half as much as a normal generateContent call, but it runs asynchronously.

const imageRequest = (prompt, aspectRatio) => ({
  contents: [{ role: 'user', parts: [{ text: prompt }] }],
  generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
});

/** Submit an image generation batch. Returns the batch name ("batches/..."). */
export async function submitImageBatch(prompt, { aspectRatio = '16:9', displayName = 'hn-qiita' } = {}) {
  const res = await call(`/models/${config.imageModel}:batchGenerateContent`, {
    batch: {
      display_name: displayName,
      input_config: { requests: { requests: [{ request: imageRequest(prompt, aspectRatio), metadata: { key: 'image' } }] } },
    },
  }, { key: config.imageKey });
  return res.name;
}

function imageFromResponse(response) {
  const parts = response?.candidates?.[0]?.content?.parts || [];
  const data = parts.map((p) => p.inlineData || p.inline_data).find(Boolean);
  return data ? { bytes: Buffer.from(data.data, 'base64'), mimeType: data.mimeType || data.mime_type || 'image/png' } : null;
}

/**
 * Check a batch. Returns { state: 'pending' } | { state: 'done', image } | { state: 'failed', error }.
 */
export async function getImageBatch(name) {
  const b = await call(`/${name}`, null, { key: config.imageKey, method: 'GET' });
  const state = b.metadata?.state || b.state || '';
  if (!b.done && !/SUCCEEDED|FAILED|CANCELLED|EXPIRED/.test(state)) return { state: 'pending' };
  if (!/SUCCEEDED/.test(state) && !b.response) return { state: 'failed', error: `${state} ${JSON.stringify(b.error || '')}` };
  const out = b.response || b.metadata?.output || {};
  const list = out.inlinedResponses?.inlinedResponses || out.inlinedResponses || [];
  const first = Array.isArray(list) ? list[0] : null;
  if (first?.error) return { state: 'failed', error: JSON.stringify(first.error) };
  const image = imageFromResponse(first?.response);
  return image ? { state: 'done', image } : { state: 'failed', error: 'no image in batch response' };
}

// ------------------------------------------------------ Interactions (agent)
/**
 * Run an Antigravity agent interaction in the background and poll until it finishes.
 * Pass environmentId / previousId to continue in the same sandbox / conversation.
 */
export async function runAgent(text, { environmentId, previousId } = {}) {
  const body = {
    agent: config.agent,
    input: [{ type: 'text', text }],
    environment: environmentId || { type: 'remote' },
    background: true,
  };
  if (previousId) body.previous_interaction_id = previousId;
  let it = await call('/interactions', body, { timeoutMs: 300_000 });
  const deadline = Date.now() + config.agentTimeoutMin * 60_000;
  while (it.status === 'in_progress' || it.status === 'queued') {
    if (Date.now() > deadline) {
      await call(`/interactions/${it.id}:cancel`, {}).catch(() => {});
      throw new Error(`Agent interaction ${it.id} timed out`);
    }
    await sleep(10_000);
    it = await call(`/interactions/${it.id}`, null, { method: 'GET' });
  }
  console.log(`agent interaction ${it.id}: ${it.status}, tokens=${it.usage?.total_tokens ?? '?'}`);
  if (it.status === 'failed') throw new Error(`Agent failed: ${JSON.stringify(it.error || it).slice(0, 1000)}`);
  return {
    id: it.id,
    status: it.status,
    environmentId: it.environment_id || it.environment?.id || environmentId,
    text: it.output_text ?? '',
  };
}

/** Download a file from an agent environment (path relative to the sandbox root, e.g. workspace/article.md). */
export async function downloadEnvFile(environmentId, path) {
  need('geminiKey');
  const url = `${BASE}/environments/${environmentId}/files/${path.split('/').map(encodeURIComponent).join('/')}?alt=media`;
  const res = await fetchRetry(url, { headers: { 'x-goog-api-key': config.geminiKey } }, { label: `env file ${path}`, retries: 2 });
  if (!res.ok) throw new Error(`download ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return Buffer.from(await res.arrayBuffer());
}
