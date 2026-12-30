import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, planFor } from './config.mjs';
import { hashPassword, verifyPassword, randomToken, sha256, normalizeEmail, validEmail, cleanText } from './security.mjs';
import { transaction, toBlob } from './db.mjs';
import { normalizeText, chunkText, fetchUrlText } from './ingest.mjs';
import { retrieveChunks } from './retrieval.mjs';
import { runVerifiedAnswer } from './pipeline.mjs';

const SESSION_COOKIE = 'vc_session';
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

export function createApp({ db, embed = null, generateStream = null, verifyClaims = null, aiStatus = () => ({ configured: Boolean(generateStream), provider: generateStream ? 'Configured' : 'Not configured' }), publicDir = config.publicDir }) {
  const dummyHash = hashPassword('invalid-password-placeholder');
  const loginWindow = new Map();
  const now = () => Date.now();

  function monthStart(ts = Date.now()) { const d = new Date(ts); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
  function nextMonth(ts = Date.now()) { const d = new Date(ts); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString(); }
  function usageSnapshot(workspaceId) {
    const ws = db.prepare('SELECT id, name, plan FROM workspaces WHERE id = ?').get(workspaceId);
    if (!ws) throw fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
    const plan = planFor(ws.plan);
    const used = Number(db.prepare("SELECT COUNT(*) AS c FROM usage_events WHERE workspace_id = ? AND kind = 'research' AND created_at >= ?").get(workspaceId, monthStart()).c);
    const docs = Number(db.prepare('SELECT COUNT(*) AS c FROM documents WHERE workspace_id = ?').get(workspaceId).c);
    const keys = Number(db.prepare('SELECT COUNT(*) AS c FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL').get(workspaceId).c);
    return { plan: { id: plan.id, name: plan.name, priceMonthly: plan.priceMonthly }, questionsUsed: used, questionsLimit: plan.questionsPerMonth, resetAt: nextMonth(), documentsUsed: docs, documentsLimit: plan.maxDocuments, maxDocumentBytes: plan.maxDocumentBytes, apiKeysUsed: keys, apiKeysLimit: plan.maxApiKeys };
  }

  function parseCookies(header) { const out = {}; for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i < 0) continue; out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } return out; }
  function cookie(value, maxAge) { return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`; }
  function createSession(userId) { const token = randomToken(32); db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), userId, now(), now() + SESSION_TTL); return token; }
  function sessionAuth(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]; if (!token) return null;
    const row = db.prepare(`SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.email, u.name, w.id AS workspace_id, w.name AS workspace_name, w.plan
      FROM sessions s JOIN users u ON u.id = s.user_id JOIN memberships m ON m.user_id = u.id JOIN workspaces w ON w.id = m.workspace_id WHERE s.token_hash = ?`).get(sha256(token));
    if (!row) return null;
    if (Number(row.expires_at) <= now()) { db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id); return null; }
    return { sessionId: Number(row.session_id), user: { id: Number(row.user_id), email: row.email, name: row.name }, workspace: { id: Number(row.workspace_id), name: row.workspace_name, plan: row.plan } };
  }
  function apiKeyAuth(req) {
    const header = String(req.headers.authorization || ''); if (!header.startsWith('Bearer ')) return null;
    const raw = header.slice(7).trim(); if (!raw.startsWith('vc_live_') || raw.length < 24) return null;
    const row = db.prepare(`SELECT k.id AS key_id, k.workspace_id, k.user_id, k.name AS key_name, u.email, u.name, w.name AS workspace_name, w.plan
      FROM api_keys k JOIN users u ON u.id = k.user_id JOIN workspaces w ON w.id = k.workspace_id WHERE k.key_hash = ? AND k.revoked_at IS NULL`).get(sha256(raw));
    if (!row) return null;
    db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), row.key_id);
    return { keyId: Number(row.key_id), user: { id: Number(row.user_id), email: row.email, name: row.name }, workspace: { id: Number(row.workspace_id), name: row.workspace_name, plan: row.plan } };
  }
  function checkLoginRate(req) {
    const ip = req.socket.remoteAddress || 'unknown'; const stamp = now(); const entry = loginWindow.get(ip);
    if (!entry || stamp - entry.start > 15 * 60 * 1000) { loginWindow.set(ip, { start: stamp, count: 1 }); return; }
    entry.count += 1; if (entry.count > 30) throw fail(429, 'RATE_LIMITED', 'Too many login attempts. Please wait 15 minutes and try again.');
  }

  function baseHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  }
  function sendJson(res, status, payload, headers = {}) { const body = JSON.stringify(payload); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers }); res.end(body); }
  function sendError(res, error) { const status = Number(error.status) || 500; if (status >= 500) console.error('[vericite]', error.code || 'ERROR', error.message, error.detail || ''); const payload = { error: { code: error.code || 'INTERNAL_ERROR', message: status >= 500 && !error.code ? 'Something went wrong on our side.' : error.message } }; if (res.headersSent) { try { res.end(); } catch {} return; } sendJson(res, status, payload); }
  async function readBody(req, max = 2_100_000) { const length = Number(req.headers['content-length'] || 0); if (length > max) throw fail(413, 'BODY_TOO_LARGE', 'Request body is too large.'); const chunks = []; let total = 0; for await (const chunk of req) { total += chunk.length; if (total > max) throw fail(413, 'BODY_TOO_LARGE', 'Request body is too large.'); chunks.push(chunk); } return Buffer.concat(chunks); }
  async function readJson(req, max) { const ct = String(req.headers['content-type'] || ''); if (!ct.toLowerCase().startsWith('application/json')) throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON with Content-Type: application/json.'); const buf = await readBody(req, max); if (!buf.length) return {}; try { return JSON.parse(buf.toString('utf8')); } catch { throw fail(400, 'INVALID_JSON', 'Request body is not valid JSON.'); } }

  function publicUser(auth) { return { user: auth.user, workspace: { id: auth.workspace.id, name: auth.workspace.name, plan: auth.workspace.plan }, usage: usageSnapshot(auth.workspace.id), ai: aiStatus() }; }
  function listDocuments(workspaceId) { return db.prepare(`SELECT d.id, d.title, d.source_type AS sourceType, d.source_url AS sourceUrl, d.byte_size AS byteSize, d.status, d.index_mode AS indexMode, d.created_at AS createdAt, (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunks FROM documents d WHERE d.workspace_id = ? ORDER BY d.created_at DESC`).all(workspaceId).map(r => ({ ...r, chunks: Number(r.chunks) })); }
  function getThread(workspaceId, threadId) {
    const thread = db.prepare('SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM threads WHERE id = ? AND workspace_id = ?').get(threadId, workspaceId);
    if (!thread) throw fail(404, 'THREAD_NOT_FOUND', 'Research thread not found.');
    const messages = db.prepare('SELECT id, role, content, sources_json AS sourcesJson, verification_json AS verificationJson, created_at AS createdAt FROM messages WHERE thread_id = ? ORDER BY id ASC').all(threadId).map(m => ({ id: m.id, role: m.role, content: m.content, sources: m.sourcesJson ? JSON.parse(m.sourcesJson) : [], createdAt: m.createdAt, verification: m.verificationJson ? JSON.parse(m.verificationJson) : null }));
    return { ...thread, messages };
  }

  async function addDocument(auth, { title, content, sourceType = 'text', sourceUrl = null }) {
    const plan = planFor(auth.workspace.plan); const usage = usageSnapshot(auth.workspace.id);
    if (usage.documentsUsed >= plan.maxDocuments) throw fail(403, 'PLAN_LIMIT', `Your ${plan.name} workspace can hold ${plan.maxDocuments} sources. Delete one before adding another.`);
    const text = normalizeText(content); if (!text) throw fail(400, 'EMPTY_SOURCE', 'There is no readable text in this source.');
    const bytes = Buffer.byteLength(text, 'utf8'); if (bytes > plan.maxDocumentBytes) throw fail(413, 'SOURCE_TOO_LARGE', `This source is larger than your ${Math.round(plan.maxDocumentBytes / 1000)} KB per-document allowance.`);
    const safeTitle = cleanText(title, 180) || (sourceUrl ? new URL(sourceUrl).hostname : 'Untitled source');
    const safeType = ['text', 'markdown', 'csv', 'url'].includes(sourceType) ? sourceType : 'text';
    const chunks = chunkText(text); if (!chunks.length) throw fail(400, 'EMPTY_SOURCE', 'There is no indexable text in this source.');
    const created = now();
    const docId = Number(db.prepare('INSERT INTO documents(workspace_id, title, source_type, source_url, content, byte_size, status, index_mode, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(auth.workspace.id, safeTitle, safeType, sourceUrl, text, bytes, 'processing', 'lexical', created).lastInsertRowid);
    let vectors = 0;
    try {
      for (const c of chunks) {
        let embedding = null;
        if (typeof embed === 'function' && aiStatus().configured) { try { const vec = await embed(c.content, 'RETRIEVAL_DOCUMENT'); if (Array.isArray(vec) && vec.length) { embedding = toBlob(vec); vectors += 1; } } catch (error) { console.error('[vericite] embedding fallback', error.message); } }
        db.prepare('INSERT INTO chunks(document_id, workspace_id, ordinal, content, token_count, embedding, created_at) VALUES (?,?,?,?,?,?,?)').run(docId, auth.workspace.id, c.ordinal, c.content, c.tokenCount, embedding, created);
      }
      db.prepare('UPDATE documents SET status = ?, index_mode = ? WHERE id = ?').run('ready', vectors ? 'hybrid' : 'lexical', docId);
    } catch (error) { db.prepare("UPDATE documents SET status = 'failed' WHERE id = ?").run(docId); throw error; }
    return listDocuments(auth.workspace.id).find(d => d.id === docId);
  }

  function publicSources(chunks) { return chunks.map(c => ({ number: c.number, documentId: c.documentId, passage: c.ordinal + 1, title: c.title, sourceType: c.sourceType, sourceUrl: c.sourceUrl, excerpt: c.excerpt, score: c.score })); }
  function safeStreamError(error) { if (error.code === 'AI_NOT_CONFIGURED' || error.code === 'AI_PROVIDER_ERROR' || error.code === 'VERIFIER_ERROR' || error.code === 'VERIFIER_UNAVAILABLE' || error.code === 'PLAN_LIMIT') return error.message; return 'The answer could not be completed. Please try again.'; }

  async function prepareResearch(auth, questionInput, threadIdInput) {
    const question = String(questionInput || '').trim(); if (question.length < 3) throw fail(400, 'INVALID_QUESTION', 'Ask a question with at least 3 characters.'); if (question.length > 2000) throw fail(400, 'QUESTION_TOO_LONG', 'Questions are limited to 2,000 characters.');
    if (!aiStatus().configured) throw fail(503, 'AI_NOT_CONFIGURED', 'AI is not configured. Add GEMINI_API_KEY to .env and restart the server.');
    const usage = usageSnapshot(auth.workspace.id); if (usage.questionsUsed >= usage.questionsLimit) throw fail(402, 'PLAN_LIMIT', `You have used all ${usage.questionsLimit} research questions for this month. Your allowance resets ${new Date(usage.resetAt).toLocaleDateString('en', { month: 'short', day: 'numeric' })}.`);
    let thread; let createdThread = false;
    if (threadIdInput != null && threadIdInput !== '') { const id = Number(threadIdInput); if (!Number.isInteger(id) || id < 1) throw fail(400, 'INVALID_THREAD', 'Invalid research thread.'); thread = db.prepare('SELECT id, title FROM threads WHERE id = ? AND workspace_id = ?').get(id, auth.workspace.id); if (!thread) throw fail(404, 'THREAD_NOT_FOUND', 'Research thread not found.'); }
    else { const title = question.replace(/\s+/g, ' ').slice(0, 72) + (question.length > 72 ? '…' : ''); const ts = now(); const id = Number(db.prepare('INSERT INTO threads(workspace_id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?)').run(auth.workspace.id, auth.user.id, title, ts, ts).lastInsertRowid); thread = { id, title }; createdThread = true; }
    const history = db.prepare('SELECT role, content FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 6').all(thread.id).reverse();
    const chunks = await retrieveChunks(db, auth.workspace.id, question, { embed, limit: 5 });
    if (!chunks.length) { if (createdThread) db.prepare('DELETE FROM threads WHERE id = ?').run(thread.id); throw fail(422, 'NO_SOURCES', 'Add at least one source document before asking a question.'); }
    const userMessageId = Number(db.prepare("INSERT INTO messages(thread_id, role, content, created_at) VALUES (?, 'user', ?, ?)").run(thread.id, question, now()).lastInsertRowid);
    const usageId = Number(db.prepare("INSERT INTO usage_events(workspace_id, kind, thread_id, created_at) VALUES (?, 'research', ?, ?)").run(auth.workspace.id, thread.id, now()).lastInsertRowid);
    return { question, thread, createdThread, history, chunks, userMessageId, usageId };
  }
  function rollbackResearch(ctx) { try { db.prepare('DELETE FROM usage_events WHERE id = ?').run(ctx.usageId); db.prepare('DELETE FROM messages WHERE id = ?').run(ctx.userMessageId); if (ctx.createdThread) db.prepare('DELETE FROM threads WHERE id = ?').run(ctx.thread.id); } catch (error) { console.error('[vericite] rollback', error.message); } }
  function publicVerification(v) {
    if (!v) return null;
    return { ...v, citations: (v.citations || []).map(c => c.verdict === 'supported' ? c : { claimId: c.claimId, number: c.number, title: c.title, verdict: c.verdict, evidenceQuote: '', reason: c.reason }), removed: (v.removed || []).map(r => ({ claimId: r.claimId, reason: r.reason })) };
  }
  function finishResearch(auth, ctx, answer, verification = null) {
    const safeVerification = publicVerification(verification);
    const sources = publicSources(ctx.chunks); const ts = now();
    const messageId = Number(db.prepare("INSERT INTO messages(thread_id, role, content, sources_json, verification_json, created_at) VALUES (?, 'assistant', ?, ?, ?, ?)").run(ctx.thread.id, answer, JSON.stringify(sources), safeVerification ? JSON.stringify(safeVerification) : null, ts).lastInsertRowid);
    db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(ts, ctx.thread.id);
    return { answer, threadId: ctx.thread.id, messageId, sources, verification: safeVerification, usage: usageSnapshot(auth.workspace.id) };
  }

  async function handle(req, res) {
    baseHeaders(res);
    const url = new URL(req.url, 'http://localhost'); const pathname = url.pathname; const method = req.method || 'GET';
    if (pathname === '/api/health' && method === 'GET') return sendJson(res, 200, { ok: true, service: 'vericite', version: '0.2.0', ai: aiStatus(), time: new Date().toISOString() });

    if (pathname === '/api/auth/register' && method === 'POST') {
      checkLoginRate(req); const body = await readJson(req, 20000); const name = cleanText(body.name, 80); const email = normalizeEmail(body.email); const password = String(body.password || '');
      if (name.length < 2) throw fail(400, 'INVALID_NAME', 'Please enter your name.'); if (!validEmail(email)) throw fail(400, 'INVALID_EMAIL', 'Please enter a valid email address.'); if (password.length < 8 || password.length > 200) throw fail(400, 'WEAK_PASSWORD', 'Use a password with at least 8 characters.');
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw fail(409, 'EMAIL_IN_USE', 'An account with this email already exists. Sign in instead.');
      const passwordHash = hashPassword(password); const notes = cleanText(body.workspaceName, 80); const ts = now(); const hash = passwordHash;
      const ids = transaction(db, () => { const uid = Number(db.prepare('INSERT INTO users(email, name, password_hash, created_at) VALUES (?,?,?,?)').run(email, name, hash, ts).lastInsertRowid); const wid = Number(db.prepare('INSERT INTO workspaces(owner_id, name, plan, created_at) VALUES (?,?,?,?)').run(uid, notes || `${name.split(' ')[0]}’s workspace`, 'free', ts).lastInsertRowid); db.prepare("INSERT INTO memberships(user_id, workspace_id, role, created_at) VALUES (?,?, 'owner', ?)").run(uid, wid, ts); return { uid, wid }; });
      const token = createSession(ids.uid); const auth = { sessionId: 0, user: { id: ids.uid, email, name }, workspace: { id: ids.wid, name: notes || `${name.split(' ')[0]}’s workspace`, plan: 'free' } }; return sendJson(res, 201, publicUser(auth), { 'Set-Cookie': cookie(token, SESSION_TTL / 1000) });
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      checkLoginRate(req); const body = await readJson(req, 20000); const email = normalizeEmail(body.email); const password = String(body.password || ''); const row = db.prepare('SELECT id, email, name, password_hash FROM users WHERE email = ?').get(email); const ok = verifyPassword(password, row ? row.password_hash : dummyHash); if (!row || !ok) throw fail(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
      const token = createSession(Number(row.id)); const ws = db.prepare('SELECT w.id, w.name, w.plan FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE m.user_id = ? ORDER BY w.id LIMIT 1').get(row.id); const auth = { user: { id: Number(row.id), email: row.email, name: row.name }, workspace: { id: Number(ws.id), name: ws.name, plan: ws.plan } }; return sendJson(res, 200, publicUser(auth), { 'Set-Cookie': cookie(token, SESSION_TTL / 1000) });
    }
    if (pathname === '/api/auth/logout' && method === 'POST') { const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]; if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token)); return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) }); }

    if (pathname === '/api/v1/research' && method === 'POST') {
      const auth = apiKeyAuth(req); if (!auth) throw fail(401, 'INVALID_API_KEY', 'Missing or invalid API key. Send Authorization: Bearer vc_live_…');
      const body = await readJson(req, 100_000); const ctx = await prepareResearch(auth, body.question, body.threadId);
      try {
        const verified = await runVerifiedAnswer({ question: ctx.question, chunks: ctx.chunks, history: ctx.history, generateStream, verifyClaims });
        const out = finishResearch(auth, ctx, verified.answer, verified.verification);
        return sendJson(res, 200, { answer: out.answer, sources: out.sources, verification: out.verification, threadId: out.threadId, messageId: out.messageId, usage: out.usage });
      }      catch (error) { rollbackResearch(ctx); throw error; }
    }

    if (pathname.startsWith('/api/')) {
      const auth = sessionAuth(req);
      if (!auth) throw fail(401, 'AUTH_REQUIRED', 'Please sign in to continue.');
      if (pathname === '/api/auth/me' && method === 'GET') return sendJson(res, 200, publicUser(auth));

      if (pathname === '/api/documents' && method === 'GET') return sendJson(res, 200, { documents: listDocuments(auth.workspace.id) });
      if (pathname === '/api/documents' && method === 'POST') {
        const body = await readJson(req, 2_100_000); const doc = await addDocument(auth, { title: body.title, content: body.content, sourceType: body.sourceType || 'text', sourceUrl: null }); return sendJson(res, 201, { document: doc });
      }
      if (pathname === '/api/documents/url' && method === 'POST') {
        const body = await readJson(req, 20000); if (!body.url) throw fail(400, 'INVALID_URL', 'Enter a page URL.'); const fetched = await fetchUrlText(body.url); const doc = await addDocument(auth, { title: body.title || fetched.title, content: fetched.text, sourceType: 'url', sourceUrl: fetched.sourceUrl }); return sendJson(res, 201, { document: doc });
      }
      const docMatch = pathname.match(/^\/api\/documents\/(\d+)$/); if (docMatch && method === 'DELETE') { const id = Number(docMatch[1]); const existing = db.prepare('SELECT id FROM documents WHERE id = ? AND workspace_id = ?').get(id, auth.workspace.id); if (!existing) throw fail(404, 'DOCUMENT_NOT_FOUND', 'Source document not found.'); db.prepare('DELETE FROM documents WHERE id = ?').run(id); res.writeHead(204); return res.end(); }

      if (pathname === '/api/threads' && method === 'GET') { const threads = db.prepare(`SELECT t.id, t.title, t.created_at AS createdAt, t.updated_at AS updatedAt, (SELECT content FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS preview, (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS messageCount FROM threads t WHERE t.workspace_id = ? ORDER BY t.updated_at DESC LIMIT 40`).all(auth.workspace.id).map(t => ({ ...t, messageCount: Number(t.messageCount), preview: t.preview ? String(t.preview).replace(/\s+/g, ' ').slice(0, 120) : '' })); return sendJson(res, 200, { threads }); }
      const threadMatch = pathname.match(/^\/api\/threads\/(\d+)$/); if (threadMatch && method === 'GET') return sendJson(res, 200, { thread: getThread(auth.workspace.id, Number(threadMatch[1])) });
      if (threadMatch && method === 'DELETE') { const id = Number(threadMatch[1]); const result = db.prepare('DELETE FROM threads WHERE id = ? AND workspace_id = ?').run(id, auth.workspace.id); if (!Number(result.changes)) throw fail(404, 'THREAD_NOT_FOUND', 'Research thread not found.'); res.writeHead(204); return res.end(); }

      if (pathname === '/api/usage' && method === 'GET') return sendJson(res, 200, { usage: usageSnapshot(auth.workspace.id), ai: aiStatus() });

      if (pathname === '/api/keys' && method === 'GET') return sendJson(res, 200, { keys: db.prepare('SELECT id, name, prefix, created_at AS createdAt, last_used_at AS lastUsedAt FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at DESC').all(auth.workspace.id) });
      if (pathname === '/api/keys' && method === 'POST') {
        const body = await readJson(req, 20000); const name = cleanText(body.name, 80); if (name.length < 2) throw fail(400, 'INVALID_KEY_NAME', 'Give this key a name, such as “Production integration”.'); const usage = usageSnapshot(auth.workspace.id); if (usage.apiKeysUsed >= usage.apiKeysLimit) throw fail(403, 'PLAN_LIMIT', `Your ${usage.plan.name} workspace can have ${usage.apiKeysLimit} active API keys. Revoke one first.`);
        const secret = `vc_live_${randomToken(30)}`; const prefix = secret.slice(0, 15); const ts = now(); const id = Number(db.prepare('INSERT INTO api_keys(workspace_id, user_id, name, prefix, key_hash, created_at) VALUES (?,?,?,?,?,?)').run(auth.workspace.id, auth.user.id, name, prefix, sha256(secret), ts).lastInsertRowid); return sendJson(res, 201, { key: { id, name, prefix, createdAt: ts, lastUsedAt: null }, secret, notice: 'Copy this key now. For your security it will not be shown again.' });
      }
      const keyMatch = pathname.match(/^\/api\/keys\/(\d+)$/); if (keyMatch && method === 'DELETE') { const id = Number(keyMatch[1]); const result = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL').run(now(), id, auth.workspace.id); if (!Number(result.changes)) throw fail(404, 'KEY_NOT_FOUND', 'API key not found.'); res.writeHead(204); return res.end(); }

      if (pathname === '/api/research/stream' && method === 'POST') {
        const body = await readJson(req, 100_000); const ctx = await prepareResearch(auth, body.question, body.threadId);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.flushHeaders?.();
        const event = (name, data) => { if (!res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };
        event('meta', { threadId: ctx.thread.id, userMessageId: ctx.userMessageId });
        try {
          const verified = await runVerifiedAnswer({ question: ctx.question, chunks: ctx.chunks, history: ctx.history, generateStream, verifyClaims, onStage: (stage) => event('verifying', stage) });
          const out = finishResearch(auth, ctx, verified.answer, verified.verification);
          event('delta', { text: out.answer });
          event('done', { threadId: out.threadId, messageId: out.messageId, sources: out.sources, verification: out.verification, usage: out.usage }); res.end(); return;
        } catch (error) { rollbackResearch(ctx); event('error', { message: safeStreamError(error) }); res.end(); return; }
      }
      throw fail(404, 'NOT_FOUND', 'API route not found.');
    }

    if (method !== 'GET' && method !== 'HEAD') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    let rel; try { rel = decodeURIComponent(pathname); } catch { throw fail(400, 'BAD_REQUEST', 'Invalid path.'); }
    if (rel === '/') rel = '/index.html';
    const candidate = path.resolve(publicDir, '.' + rel); if (!candidate.startsWith(publicDir + path.sep)) throw fail(404, 'NOT_FOUND', 'Not found.');
    let stat; try { stat = fs.statSync(candidate); } catch { throw fail(404, 'NOT_FOUND', 'Not found.'); }
    if (!stat.isFile()) throw fail(404, 'NOT_FOUND', 'Not found.');
    const ext = path.extname(candidate).toLowerCase(); const file = fs.readFileSync(candidate);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': file.length, 'Cache-Control': ext === '.ttf' ? 'public, max-age=31536000, immutable' : 'no-cache' }); if (method === 'HEAD') return res.end(); return res.end(file);
  }

  return http.createServer((req, res) => { handle(req, res).catch(error => sendError(res, error)); });
}
