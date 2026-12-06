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

/** Generate one image. Returns { bytes: Buffer, mimeType } or null. */
export async function generateImage(prompt, aspectRatio = '16:9') {
  if (!config.imageKey) return null;
  const res = await call(`/models/${config.imageModel}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
  }, { key: config.imageKey, timeoutMs: 180_000 });
  const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData || p.inline_data);
  const data = part?.inlineData || part?.inline_data;
  if (!data) return null;
  return { bytes: Buffer.from(data.data, 'base64'), mimeType: data.mimeType || data.mime_type || 'image/png' };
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
