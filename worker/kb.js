// YogAI Knowledge Centre: retrieval (used by the chatbot) + admin API.
// Secrets: KB_SUPABASE_URL, KB_SUPABASE_ANON_KEY, KB_SUPABASE_SERVICE_KEY, KB_ADMIN_EMAILS
// Optional vars: KB_EMBEDDINGS ("on" enables semantic search), KB_MIN_SIM (default 0.55), KB_EMBED_MODEL
const BUCKET = 'kb-pdfs', MAX_PDF = 50 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH_RE = /^docs\/[0-9a-f-]{36}\.pdf$/i;
const EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
const memo = new Map();
const limited = (key, max, ms = 60000) => {
  const n = Date.now(); const a = (memo.get(key) || []).filter((t) => n - t < ms); a.push(n); memo.set(key, a);
  if (memo.size > 500) memo.clear(); return a.length > max;
};
const clean = (s, max) => String(s ?? '').replace(/\u0000/g, '').trim().slice(0, max);
const embedOn = (env) => String(env.KB_EMBEDDINGS || '').toLowerCase() === 'on' && !!env.AI;
const kbConfigured = (env) => !!(env.KB_SUPABASE_URL && env.KB_SUPABASE_SERVICE_KEY);
const pg = (h) => (h.page_start ? (h.page_end && h.page_end !== h.page_start ? `${h.page_start}–${h.page_end}` : `${h.page_start}`) : '');
const pubSources = (list) => list.map((h, i) => ({ n: i + 1, title: h.title, author: h.author || '', category: h.category || '', pages: pg(h) }));
const adminSources = (list) => list.map((h, i) => ({ ...pubSources([h])[0], n: i + 1, doc_id: h.document_id, page_start: h.page_start || null, snippet: String(h.content).slice(0, 240), similarity: h.sim == null ? null : Math.round(h.sim * 100) / 100, keyword_match: !!h.lex }));
const vec = (v) => '[' + v.map((x) => x.toFixed(5)).join(',') + ']';

function corsHeaders(req, env) {
  const o = req.headers.get('origin') || '';
  const ok = [env.ALLOWED_ORIGIN, 'http://localhost:8000', 'http://127.0.0.1:8000'].filter(Boolean);
  return ok.includes(o) ? { 'access-control-allow-origin': o, vary: 'origin', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS', 'access-control-max-age': '600' } : { vary: 'origin' };
}
const svc = (env, extra = {}) => { const k = env.KB_SUPABASE_SERVICE_KEY; return { apikey: k, ...(String(k).startsWith('sb_secret_') ? {} : { authorization: 'Bearer ' + k }), ...extra }; };
const rest = (env, path, init = {}) => fetch(`${env.KB_SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: svc(env, { 'content-type': 'application/json', ...(init.headers || {}) }) });
async function readJson(req) {
  const raw = await req.text(); if (raw.length > 1500000) throw Object.assign(new Error('Request too large'), { code: 413 });
  try { return JSON.parse(raw || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { code: 400 }); }
}
async function embedBatch(env, texts) {
  const r = await env.AI.run(env.KB_EMBED_MODEL || EMBED_MODEL, { text: texts });
  const d = r && r.data;
  if (!Array.isArray(d) || d.length !== texts.length || !d.every((v) => Array.isArray(v) && v.length === 768)) throw new Error('Embedding model returned an unexpected result');
  return d;
}

// ---------------- retrieval (used by /api/chat and the Test panel) ----------------
async function kbRetrieve(env, q, n = 6) {
  const body = { q: clean(q, 500), n };
  if (embedOn(env)) { try { body.q_emb = vec((await embedBatch(env, [body.q]))[0]); } catch (e) { /* fall back to keyword search */ } }
  const r = await fetch(`${env.KB_SUPABASE_URL}/rest/v1/rpc/kb_search`, { method: 'POST', headers: svc(env, { 'content-type': 'application/json' }), body: JSON.stringify(body), signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('Knowledge search failed (' + r.status + ')');
  const rows = await r.json();
  const minSim = Number(env.KB_MIN_SIM) || 0.55;
  return rows.filter((h) => h.lex || (h.sim != null && h.sim >= minSim)).slice(0, n);
}

async function kbContext(env, message, history = []) {
  const none = { block: '', sources: [], hits: [], error: '' };
  try {
    if (!kbConfigured(env)) return none;
    let q = String(message || '');
    const lastUser = [...(Array.isArray(history) ? history : [])].reverse().find((m) => m && m.role === 'user' && typeof m.content === 'string');
    if (q.length < 40 && lastUser) q = lastUser.content.slice(0, 300) + ' ' + q;
    const list = await kbRetrieve(env, q, 6);
    console.log('[kb] retrieved', list.length, 'passages for:', q.slice(0, 60));
    if (!list.length) return none;
    let total = 0; const used = [];
    for (const h of list) { const t = String(h.content).slice(0, 1200); if (total + t.length > 5000) break; total += t.length; used.push({ ...h, content: t }); }
    const body = used.map((h, i) => `[${i + 1}] "${h.title}"${h.author ? ' by ' + h.author : ''}${pg(h) ? ` (PDF page ${pg(h)})` : ''}:\n${h.content}`).join('\n\n');
    const block = 'Reference excerpts from documents uploaded to YogAI (use them when they help answer the question):\n\n' + body +
      '\n\nHow to answer:\n' +
      '- When a sentence relies on an excerpt, put that excerpt\'s number in square brackets at the end of the sentence, like [1]. Example: "The pose is held for ten breaths [2]."\n' +
      '- Use only the numbers listed above. Never invent sources, authors or page numbers.\n' +
      '- If the excerpts do not cover the question, say the uploaded documents do not cover it, and label anything you add as general knowledge.\n' +
      '- Keep traditional Yoga/Ayurvedic beliefs separate from modern scientific evidence. You are a wellness guide, not a diagnostic or medical tool.';
    return { block, sources: pubSources(used), hits: used, error: '' };
  } catch (e) { console.error('[kb] retrieval failed:', String(e.message || e)); return { ...none, error: String(e.message || e) }; }
}

// Removes citation numbers that don't exist and returns only the sources the answer actually cites.
const kbTokens = (t) => String(t).toLowerCase().replace(/\[\d{1,2}\]/g, ' ').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
const kbGrams = (tokens, n = 5) => { const g = new Set(); for (let i = 0; i + n <= tokens.length; i++) g.add(tokens.slice(i, i + n).join(' ')); return g; };
function kbFinalize(text, kb) {
  const k = kb && kb.sources ? kb.sources.length : 0;
  if (!k) return { text, sources: [] };
  const cited = new Set();
  const fixed = String(text).replace(/\s?\[(\d{1,2})\]/g, (m, d) => { const n = +d; if (n >= 1 && n <= k) { cited.add(n); return m; } return ''; });
  // Also count a source when the answer's wording clearly comes from that passage (2+ shared 5-word sequences), even if the model forgot to write [n].
  const replyGrams = kbGrams(kbTokens(fixed));
  (kb.hits || []).forEach((h, i) => { let shared = 0; for (const g of kbGrams(kbTokens(h.content))) if (replyGrams.has(g)) shared++; if (shared >= 2) cited.add(i + 1); });
  return { text: fixed, sources: kb.sources.filter((s) => cited.has(s.n)) };
}

// ---------------- admin API ----------------
async function authAdmin(req, env) {
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return { code: 401, err: 'Sign in required' };
  const r = await fetch(env.KB_SUPABASE_URL + '/auth/v1/user', { headers: { apikey: env.KB_SUPABASE_ANON_KEY, authorization: 'Bearer ' + tok } });
  if (!r.ok) return { code: 401, err: 'Session expired, sign in again' };
  const u = await r.json();
  const admins = String(env.KB_ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (!u.email || !u.email_confirmed_at || !admins.includes(u.email.toLowerCase())) return { code: 403, err: 'Not an administrator' };
  return { user: u };
}
const getDoc = async (env, id) => { const r = await rest(env, `kb_documents?id=eq.${id}&select=*`); const j = await r.json().catch(() => null); if (!r.ok || !Array.isArray(j)) throw new Error('Database error: ' + ((j && j.message) || r.status)); return j[0]; };
const patchDoc = (env, id, o) => rest(env, `kb_documents?id=eq.${id}`, { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ ...o, updated_at: new Date().toISOString() }) });
const delChunks = (env, id) => rest(env, `kb_chunks?document_id=eq.${id}`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
const delObj = (env, path) => fetch(`${env.KB_SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, { method: 'DELETE', headers: svc(env) }).then(async (r) => { if (!r.ok) console.error('[kb] storage delete failed', r.status, (await r.text()).slice(0, 160)); return r.ok; }).catch((e) => { console.error('[kb] storage delete error', String(e)); return false; });

async function inspectPdf(env, path) {
  const r = await fetch(`${env.KB_SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, { headers: svc(env, { range: 'bytes=0-7' }) });
  if (!r.ok) return { ok: false, why: 'File not found in storage' };
  const rd = r.body.getReader(); const { value } = await rd.read(); try { rd.cancel(); } catch {}
  const head = new TextDecoder().decode((value || new Uint8Array()).slice(0, 5));
  const cr = r.headers.get('content-range'); const size = cr ? +cr.split('/')[1] : +r.headers.get('content-length') || 0;
  if (head !== '%PDF-') return { ok: false, why: 'Not a valid PDF file' };
  if (size > MAX_PDF) return { ok: false, why: 'File is larger than 50 MB' };
  return { ok: true, size };
}
async function failStuck(env) {   // runs that stopped answering for 30 minutes are failed and their partial chunks removed
  const cutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const r = await rest(env, `kb_documents?status=in.(extracting,indexing)&updated_at=lt.${cutoff}&select=id`);
  if (!r.ok) return;
  for (const d of await r.json()) { await delChunks(env, d.id); await patchDoc(env, d.id, { status: 'failed', error: 'Interrupted: processing did not finish. Use Retry.', pending_token: null, ingest_token: null, chunk_count: 0 }); }
}

async function handleKb(req, env, deps) {
  const cors = corsHeaders(req, env);
  const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (!env.KB_SUPABASE_URL || !env.KB_SUPABASE_ANON_KEY || !env.KB_SUPABASE_SERVICE_KEY || !env.KB_ADMIN_EMAILS) return send({ error: 'Knowledge Centre is not configured on the server (missing KB_* secrets)' }, 500);
  const a = await authAdmin(req, env);
  if (!a.user) return send({ error: a.err }, a.code);
  if (limited('u:' + a.user.id, 300)) return send({ error: 'Too many requests, slow down' }, 429);
  const parts = new URL(req.url).pathname.replace(/^\/api\/kb\/?/, '').split('/').filter(Boolean);
  const [r0, id, act] = parts; const m = req.method;
  try {
    if (r0 === 'docs' && !id) {
      if (m === 'GET') { await failStuck(env); const r = await rest(env, 'kb_documents?select=*&order=created_at.desc'); const j = await r.json().catch(() => null); if (!r.ok || !Array.isArray(j)) return send({ error: 'Database error: ' + ((j && (j.message || j.hint)) || ('HTTP ' + r.status)) }, 502); return send({ docs: j, embeddings: embedOn(env) }); }
      if (m === 'POST') {
        const b = await readJson(req); const title = clean(b.title, 200); const path = String(b.file_path || '');
        if (!title) return send({ error: 'Title is required' }, 400);
        if (!PATH_RE.test(path)) return send({ error: 'Invalid file path' }, 400);
        const chk = await inspectPdf(env, path);
        if (!chk.ok) { await delObj(env, path); return send({ error: chk.why }, 400); }
        const row = { title, author: clean(b.author, 200), category: clean(b.category, 60) || 'Other', description: clean(b.description, 1000), edition: clean(b.edition, 200), file_path: path, file_name: clean(b.file_name, 200), file_size: chk.size, status: 'uploaded' };
        const r = await rest(env, 'kb_documents', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify(row) });
        if (!r.ok) { await delObj(env, path); return send({ error: 'Could not save document' }, 500); }
        return send({ doc: (await r.json())[0] }, 201);
      }
    }
    if (r0 === 'docs' && UUID.test(id || '')) {
      const d = await getDoc(env, id); if (!d) return send({ error: 'Document not found' }, 404);
      if (!act && m === 'DELETE') {
        const r = await rest(env, `kb_documents?id=eq.${id}`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });   // chunks cascade: retrieval stops immediately
        if (!r.ok) return send({ error: 'Could not delete document' }, 500);
        const fileGone = d.file_path ? await delObj(env, d.file_path) : true;
        return send({ ok: true, file_deleted: fileGone });
      }
      if (act === 'meta' && m === 'POST') {
        const b = await readJson(req); const title = clean(b.title, 200);
        if (!title) return send({ error: 'Title is required' }, 400);
        await patchDoc(env, id, { title, author: clean(b.author, 200), category: clean(b.category, 60) || 'Other', edition: clean(b.edition, 200), description: clean(b.description, 1000) });
        return send({ ok: true });
      }
      if (act === 'begin' && m === 'POST') {
        const token = crypto.randomUUID();
        const r = await delChunks(env, id); if (!r.ok) return send({ error: 'Could not clear old index' }, 500);
        await patchDoc(env, id, { status: 'extracting', ingest_token: null, pending_token: token, chunk_count: 0, embedded: false, error: null });
        return send({ token, embeddings: embedOn(env) });
      }
      if (act === 'status' && m === 'POST') {
        const b = await readJson(req);
        if (!d.pending_token || b.token !== d.pending_token) return send({ error: 'This run was superseded by a newer one' }, 409);
        if (b.status === 'failed') { await delChunks(env, id); await patchDoc(env, id, { status: 'failed', error: clean(b.error, 400) || 'Processing failed', pending_token: null, ingest_token: null, chunk_count: 0 }); return send({ ok: true }); }
        if (b.status === 'indexing') { const o = { status: 'indexing' }; if (Number.isInteger(b.pages) && b.pages > 0 && b.pages <= 20000) o.pages = b.pages; await patchDoc(env, id, o); return send({ ok: true }); }
        return send({ error: 'Bad status' }, 400);
      }
      if (act === 'chunks' && m === 'POST') {
        const b = await readJson(req);
        if (!d.pending_token || b.token !== d.pending_token) return send({ error: 'This run was superseded by a newer one' }, 409);
        if (d.status !== 'indexing') return send({ error: 'Document is not in indexing state' }, 409);
        const arr = Array.isArray(b.chunks) ? b.chunks : [];
        if (!arr.length || arr.length > 40) return send({ error: 'Send 1 to 40 chunks per request' }, 400);
        const rows = [];
        for (const c of arr) {
          const text = clean(c.text, 4000); if (text.length < 20) continue;
          const ps = Number.isInteger(c.page_start) ? c.page_start : null; const pe = Number.isInteger(c.page_end) ? c.page_end : ps;
          rows.push({ document_id: id, ingest_token: b.token, page_start: ps, page_end: pe, content: text });
        }
        if (embedOn(env)) for (let i = 0; i < rows.length; i += 20) { const part = rows.slice(i, i + 20); const vs = await embedBatch(env, part.map((r) => r.content)); part.forEach((r, j) => { r.embedding = vec(vs[j]); }); }
        if (rows.length) { const r = await rest(env, 'kb_chunks', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify(rows) }); if (!r.ok) return send({ error: 'Could not store chunks' }, 500); }
        await patchDoc(env, id, {});
        return send({ ok: true, inserted: rows.length });
      }
      if (act === 'finalize' && m === 'POST') {
        const b = await readJson(req);
        if (!d.pending_token || b.token !== d.pending_token) return send({ error: 'This run was superseded by a newer one' }, 409);
        const r = await rest(env, `kb_chunks?document_id=eq.${id}&ingest_token=eq.${b.token}&select=id`, { headers: { prefer: 'count=exact', range: '0-0' } });
        const total = parseInt((r.headers.get('content-range') || '*/0').split('/')[1], 10) || 0;
        if (!total || total !== b.expected) {
          await delChunks(env, id);
          await patchDoc(env, id, { status: 'failed', error: `Indexing incomplete (stored ${total} of ${b.expected} chunks). Use Retry.`, pending_token: null, ingest_token: null, chunk_count: 0 });
          return send({ error: 'Indexing incomplete, nothing was made searchable' }, 422);
        }
        const o = { status: 'indexed', ingest_token: b.token, pending_token: null, chunk_count: total, embedded: embedOn(env), error: null };
        if (Number.isInteger(b.pages) && b.pages > 0) o.pages = b.pages;
        await patchDoc(env, id, o);   // single update: this is the moment the document becomes searchable
        return send({ ok: true, chunks: total });
      }
      if (act === 'replace' && m === 'POST') {
        const b = await readJson(req); const path = String(b.file_path || '');
        if (!PATH_RE.test(path)) return send({ error: 'Invalid file path' }, 400);
        const chk = await inspectPdf(env, path); if (!chk.ok) { await delObj(env, path); return send({ error: chk.why }, 400); }
        await delChunks(env, id);
        await patchDoc(env, id, { file_path: path, file_name: clean(b.file_name, 200), file_size: chk.size, status: 'uploaded', chunk_count: 0, pages: null, error: null, ingest_token: null, pending_token: null, embedded: false });
        if (d.file_path && d.file_path !== path) await delObj(env, d.file_path);
        return send({ ok: true });
      }
    }
    if (r0 === 'cleanup' && m === 'POST') {
      const dr = await rest(env, 'kb_documents?select=file_path'); const dj = await dr.json().catch(() => null);
      if (!dr.ok || !Array.isArray(dj)) return send({ error: 'Database error while listing documents' }, 502);
      const refs = new Set(dj.map((x) => x.file_path));
      const lr = await fetch(`${env.KB_SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, { method: 'POST', headers: svc(env, { 'content-type': 'application/json' }), body: JSON.stringify({ prefix: 'docs', limit: 1000, offset: 0 }) });
      const lj = await lr.json().catch(() => null);
      if (!lr.ok || !Array.isArray(lj)) return send({ error: 'Could not list stored files' }, 502);
      let deleted = 0, failed = 0;
      for (const o of lj) {
        const p = 'docs/' + String(o.name || '');
        if (!PATH_RE.test(p) || refs.has(p)) continue;
        if (Date.now() - new Date(o.created_at || 0).getTime() < 60 * 60 * 1000) continue;   // never touch files from the last hour (may be mid-upload)
        (await delObj(env, p)) ? deleted++ : failed++;
      }
      return send({ ok: true, deleted, failed });
    }
    if (r0 === 'test' && m === 'POST') {
      if (limited('t:' + a.user.id, 10)) return send({ error: 'Too many test questions, wait a minute (each one uses your free Workers AI allowance)' }, 429);
      const q = clean((await readJson(req)).question, 500); if (q.length < 3) return send({ error: 'Ask a longer question' }, 400);
      // Same function the real chatbot uses (answerWithKnowledge in worker.js), minus the app's built-in data.
      const res = await deps.answer(env, { message: q, history: [], systemPrompt: '', appContext: '', useKb: true });
      if (!res.ok) return send({ error: `The chatbot model is unavailable right now (${res.kind})` }, 502);
      const kb = await kbContext(env, q, []);   // for the admin panel only: shows exactly what retrieval returned
      return send({ answer: res.text, cited: res.sources, retrieved: adminSources(res.kbHits || []), kb_used: res.kbUsed, retrieval_error: kb.error || '', embeddings: embedOn(env) });
    }
    return send({ error: 'Not found' }, 404);
  } catch (e) { return send({ error: String(e.message || e) }, e.code && e.code < 600 ? e.code : 500); }
}

export { handleKb, kbContext, kbFinalize };
