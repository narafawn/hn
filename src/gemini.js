// Gemini API client: Decisions API, generateContent, Interactions API (Antigravity agent).
import { config, json, need, sleep } from './config.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

// Keys of FREE_GEMINI_API_KEY are used round-robin from the last key that worked. Agent
// interactions and their environments belong to the key (project) that created them, so they
// stay pinned to it.
let cursor = 0;
const pinned = new Map(); // interaction id / environment id -> key

const RETRY_ROUNDS = 6;
const isKeyProblem = (status, text) => status === 401 || status === 403 || (status === 400 && /API_KEY_INVALID|API key/i.test(text));

/** Send one request, rotating keys on 429 / 5xx / network errors / invalid keys. Returns { res, key }. */
export async function send(path, { method = 'POST', body, timeoutMs, keys, url } = {}) {
  const list = keys?.length ? keys : config.geminiKeys;
  if (!list.length) need('geminiKey');
  const target = url || `${BASE}${path}`;
  let last;
  for (let round = 0; round < RETRY_ROUNDS; round++) {
    let hint = Infinity;
    let keyProblem = null;
    let retryable = false;
    for (let k = 0; k < list.length; k++) {
      const i = (cursor + k) % list.length;
      const key = list[i];
      let res;
      try {
        res = await fetch(target, {
          method,
          headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'x-goog-api-key': key },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs || 120_000),
        });
      } catch (e) {
        last = e;
        retryable = true;
        continue;
      }
      if (res.status === 429 || res.status >= 500 || [400, 401, 403].includes(res.status)) {
        const text = await res.text();
        if (res.status < 429 && !isKeyProblem(res.status, text)) return { res: new Response(text, res), key };
        last = new Error(`gemini ${path}: HTTP ${res.status} (key #${i + 1}/${list.length}) ${text.slice(0, 500)}`);
        if (res.status < 429) {
          keyProblem = { res: new Response(text, res), key };
          continue;
        }
        retryable = true;
        if (res.status === 429) {
          const h = Number(res.headers.get('retry-after')) || Number(text.match(/retry in (\d+(?:\.\d+)?)\s*s/i)?.[1]);
          hint = Math.min(hint, h || 30);
        }
        if (list.length > 1) console.warn(`${last.message.slice(0, 160)} -> next key`);
        continue;
      }
      if (keys === undefined || keys === config.geminiKeys) cursor = i;
      return { res, key };
    }
    // Every key failed this round. Only bad keys: give the caller the error response.
    if (keyProblem && !retryable) return keyProblem;
    if (round < RETRY_ROUNDS - 1) {
      await sleep(hint !== Infinity ? Math.min(hint, 120) * 1000 + 1000 : 1000 * 2 ** round + Math.random() * 500);
    }
  }
  throw last;
}

async function call(path, body, { method = 'POST', timeoutMs, keys } = {}) {
  const { res, key } = await send(path, { method, body, timeoutMs, keys });
  return { body: await json(res, `gemini ${path}`), key };
}

// ---------------------------------------------------------------- Decisions
export async function decide(input, questions, model = config.decisionModel) {
  return (await call('/decisions', { model, input, questions })).body;
}

// ---------------------------------------------------------- generateContent
export async function generateJson(model, prompt, schema) {
  const { body: res } = await call(`/models/${model}:generateContent`, {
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
  need('imageKey');
  const { body: res } = await call(`/models/${config.imageModel}:batchGenerateContent`, {
    batch: {
      display_name: displayName,
      input_config: { requests: { requests: [{ request: imageRequest(prompt, aspectRatio), metadata: { key: 'image' } }] } },
    },
  }, { keys: [config.imageKey] });
  return res.name;
}

function imageFromResponse(response) {
  const parts = response?.candidates?.[0]?.content?.parts || [];
  const data = parts.map((p) => p.inlineData || p.inline_data).find(Boolean);
  return data ? { bytes: Buffer.from(data.data, 'base64'), mimeType: data.mimeType || data.mime_type || 'image/png' } : null;
}

/** Generate one image right away (normal generateContent, full price). Returns { bytes, mimeType }. */
export async function generateImage(prompt, { aspectRatio = '16:9', model = config.imageModel } = {}) {
  need('imageKey');
  const { body } = await call(`/models/${model}:generateContent`, imageRequest(prompt, aspectRatio), { keys: [config.imageKey], timeoutMs: 180_000 });
  const image = imageFromResponse(body);
  if (!image) throw new Error(`no image in response: ${JSON.stringify(body).slice(0, 300)}`);
  return image;
}

/**
 * Check a batch. Returns { state: 'pending' } | { state: 'done', image } | { state: 'failed', error }.
 */
export async function getImageBatch(name) {
  need('imageKey');
  const { body: b } = await call(`/${name}`, null, { keys: [config.imageKey], method: 'GET' });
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
export async function runAgent(text, { environmentId, previousId, timeoutMin = config.agentTimeoutMin } = {}) {
  const body = {
    agent: config.agent,
    input: [{ type: 'text', text }],
    environment: environmentId || { type: 'remote' },
    background: true,
  };
  if (previousId) body.previous_interaction_id = previousId;
  // A continuation must use the key that created the environment / previous interaction.
  const pin = pinned.get(previousId) || pinned.get(environmentId);
  let created;
  try {
    created = await call('/interactions', body, { timeoutMs: 300_000, keys: pin ? [pin] : undefined });
  } catch (e) {
    // Every key's project is out of environment storage (old environments pile up): retrying now is useless.
    if (/storage quota|RESOURCE_EXHAUSTED/i.test(e.message)) e.agentDown = true;
    throw e;
  }
  const key = created.key;
  const keys = [key];
  let it = created.body;
  pinned.set(it.id, key);
  const deadline = Date.now() + timeoutMin * 60_000;
  while (it.status === 'in_progress' || it.status === 'queued') {
    if (Date.now() > deadline) {
      await call(`/interactions/${it.id}:cancel`, {}, { keys }).catch(() => {});
      throw new Error(`Agent interaction ${it.id} timed out`);
    }
    await sleep(10_000);
    try {
      it = (await call(`/interactions/${it.id}`, null, { method: 'GET', keys })).body;
    } catch (err) {
      if (/HTTP 5\d\d|deadline/i.test(err.message)) err.agentDown = true; // the service keeps failing (retried already)
      throw err;
    }
  }
  console.log(`agent interaction ${it.id}: ${it.status}, tokens=${it.usage?.total_tokens ?? '?'}`);
  const didNothing = !(it.steps || []).length && !it.usage?.total_tokens && !it.output_text;
  // Seen 2026-12-10: "completed" after ~3 min with no steps, no tokens and no files, for every request.
  if (it.status === 'cancelled' || ((it.status === 'failed' || it.status === 'completed') && didNothing)) {
    // Not cancelled by us (that path throws above) and nothing done: the agent service itself is
    // failing (seen as "deadline_exceeded" after ~3 min for every request). Retrying now is useless.
    const e = new Error(`Agent service unavailable: interaction ${it.id} ${it.status} without doing anything (no steps, no tokens) ${JSON.stringify(it.error || '').slice(0, 300)}`);
    e.agentDown = true;
    const created = it.environment_id || it.environment?.id;
    if (!environmentId && created) { pinned.set(created, key); await deleteEnvironment(created); } // our own, empty
    throw e;
  }
  if (it.status === 'failed') throw new Error(`Agent failed: ${JSON.stringify(it.error || it).slice(0, 1000)}`);
  const envId = it.environment_id || it.environment?.id || environmentId;
  if (envId) pinned.set(envId, key);
  return {
    id: it.id,
    status: it.status,
    environmentId: envId,
    text: it.output_text ?? lastModelText(it),
  };
}

function lastModelText(it) {
  const out = (it.steps || []).filter((s) => s.type === 'model_output').pop();
  return (out?.content || []).map((c) => c.text || '').join('');
}

/**
 * Delete an agent environment once its files have been downloaded. Each one keeps the sandbox's files
 * (often 100+ MB) and the project's environment storage is limited: when it is full, every new
 * interaction fails with 429 "Project environment storage quota exceeded".
 * Only environments this run created are deleted (the keys may be shared with other apps).
 */
export async function deleteEnvironment(environmentId) {
  if (!environmentId) return;
  const pin = pinned.get(environmentId);
  try {
    const { res } = await send(`/environments/${environmentId}`, { method: 'DELETE', keys: pin ? [pin] : undefined });
    if (!res.ok && res.status !== 404) console.warn(`environment ${environmentId} not deleted: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    else console.log(`environment ${environmentId} deleted`);
  } catch (e) {
    console.warn(`environment ${environmentId} not deleted: ${e.message.slice(0, 200)}`);
  }
}

/**
 * Delete agent environments not used for `idleHours`, on every key (each key is its own project and
 * storage quota). Catches environments left behind by jobs that died before deleteEnvironment ran.
 * Returns { deleted, kept, bytes }.
 */
export async function cleanupEnvironments({ idleHours = 3 } = {}) {
  const cutoff = Date.now() - idleHours * 3600_000;
  const stats = { deleted: 0, kept: 0, bytes: 0, failed: 0 };
  for (const key of config.geminiKeys) {
    let token = '';
    const old = [];
    do {
      const { res } = await send(`/environments?pageSize=100${token ? `&pageToken=${token}` : ''}`, { method: 'GET', keys: [key] });
      if (!res.ok) { console.warn(`environments list: HTTP ${res.status}`); break; }
      const page = await res.json();
      for (const e of page.environments || []) {
        const used = Date.parse(e.last_accessed || e.updated || e.created);
        if (used < cutoff) old.push(e); else stats.kept++;
      }
      token = page.nextPageToken || '';
    } while (token);
    for (const e of old) {
      const { res } = await send(`/environments/${e.id}`, { method: 'DELETE', keys: [key] });
      if (res.ok || res.status === 404) { stats.deleted++; stats.bytes += Number(e.size_bytes || 0); } else stats.failed++;
    }
  }
  return stats;
}

/** Download a file from an agent environment (path relative to the sandbox root, e.g. workspace/article.md). */
export async function downloadEnvFile(environmentId, path) {
  const url = `${BASE}/environments/${environmentId}/files/${path.split('/').map(encodeURIComponent).join('/')}?alt=media`;
  const pin = pinned.get(environmentId);
  const { res } = await send(`/environments/${environmentId}/files/${path}`, { method: 'GET', url, keys: pin ? [pin] : undefined });
  if (!res.ok) throw new Error(`download ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return Buffer.from(await res.arrayBuffer());
}
