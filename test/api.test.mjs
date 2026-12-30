import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openDatabase } from '../src/db.mjs';
import { createApp } from '../src/app.mjs';
import { tokenize } from '../src/retrieval.mjs';
import { chunkText } from '../src/ingest.mjs';

function fakeEmbed(text) {
  const v = new Array(24).fill(0);
  for (const token of tokenize(text)) { let h = 0; for (let i = 0; i < token.length; i++) h = (h * 31 + token.charCodeAt(i)) >>> 0; v[h % v.length] += 1; }
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1; return v.map(x => x / n);
}
async function* fakeAnswer({ chunks }) { const first = (chunks[0].content.split(/(?<=[.!?])\s+/)[0] || chunks[0].content).trim().replace(/[.]$/, ''); yield `According to **${chunks[0].title}**, ${first} [1].`; }
async function fakeVerify({ claims, chunks }) {
  const results = [];
  for (const claim of claims) for (const number of claim.citations) {
    const chunk = chunks.find(c => Number(c.number) === Number(number));
    results.push({ id: `${claim.id}:${number}`, verdict: chunk ? 'supported' : 'unsupported', evidenceQuote: chunk ? chunk.content.slice(0, Math.min(80, chunk.content.length)) : '', reason: 'test fixture' });
  }
  return results;
}

async function harness(options = {}) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, embed: fakeEmbed, generateStream: options.generateStream || fakeAnswer, verifyClaims: options.verifyClaims === undefined ? fakeVerify : options.verifyClaims, aiStatus: () => ({ configured: true, provider: 'Test', model: 'fake', semanticRetrieval: true }) });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); const base = `http://127.0.0.1:${server.address().port}`;
  const client = { cookie: '', async req(path, { method = 'GET', body, auth } = {}) { const headers = {}; if (body !== undefined) headers['content-type'] = 'application/json'; if (this.cookie) headers.cookie = this.cookie; if (auth) headers.authorization = auth; const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); const set = response.headers.get('set-cookie'); if (set) this.cookie = set.split(';')[0]; const text = await response.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; } return { status: response.status, data, headers: response.headers }; } };
  return { db, server, base, client, close: async () => { await new Promise(r => server.close(r)); db.close(); } };
}

test('auth lifecycle: register, session, logout, login', async () => {
  const h = await harness();
  try {
    let r = await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Alex Morgan', email: 'Alex@Example.com', password: 'a-strong-password' } });
    assert.equal(r.status, 201); assert.equal(r.data.user.email, 'alex@example.com'); assert.equal(r.data.usage.questionsLimit, 30); assert.match(h.client.cookie, /^vc_session=/);
    r = await h.client.req('/api/auth/me'); assert.equal(r.status, 200); assert.equal(r.data.user.name, 'Alex Morgan');
    await h.client.req('/api/auth/logout', { method: 'POST' }); r = await h.client.req('/api/auth/me'); assert.equal(r.status, 401);
    r = await h.client.req('/api/auth/login', { method: 'POST', body: { email: 'alex@example.com', password: 'wrong-password' } }); assert.equal(r.status, 401);
    r = await h.client.req('/api/auth/login', { method: 'POST', body: { email: 'alex@example.com', password: 'a-strong-password' } }); assert.equal(r.status, 200);
    r = await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Other', email: 'alex@example.com', password: 'another-password' } }); assert.equal(r.status, 409);
  } finally { await h.close(); }
});

test('document indexing, hybrid retrieval, streamed answer, citations and persistence', async () => {
  const h = await harness();
  try {
    await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Research Lead', email: 'lead@example.com', password: 'a-strong-password', workspaceName: 'Research Lab' } });
    let r = await h.client.req('/api/documents', { method: 'POST', body: { title: 'Atlas launch plan', sourceType: 'text', content: 'Project Atlas launches on 14 March in Montréal. The launch budget is 120,000 dollars.\n\nThe main launch risk is supplier delay.' } }); assert.equal(r.status, 201); assert.equal(r.data.document.status, 'ready'); assert.equal(r.data.document.indexMode, 'hybrid'); assert.ok(r.data.document.chunks >= 1);
    r = await h.client.req('/api/documents', { method: 'POST', body: { title: 'Orchid pricing', sourceType: 'text', content: 'Project Orchid pricing will be 49 dollars per seat. Enterprise customers receive volume discounts.' } }); assert.equal(r.status, 201);
    r = await h.client.req('/api/research/stream', { method: 'POST', body: { question: 'When does Atlas launch?' } }); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/event-stream/); assert.match(r.data, /event: meta/); assert.match(r.data, /event: verifying/); assert.match(r.data, /event: delta/); assert.match(r.data, /event: done/); assert.match(r.data, /Atlas launch plan/);
    const doneLine = r.data.split('event: done').pop().split('data: ')[1].trim(); const done = JSON.parse(doneLine); assert.equal(done.sources[0].title, 'Atlas launch plan'); assert.equal(done.usage.questionsUsed, 1); assert.equal(done.verification.status, 'verified'); assert.ok(done.verification.citations.every(c => c.verdict === 'supported'));
    r = await h.client.req('/api/threads'); assert.equal(r.status, 200); assert.equal(r.data.threads.length, 1); assert.match(r.data.threads[0].title, /When does Atlas launch/);
    r = await h.client.req(`/api/threads/${done.threadId}`); assert.equal(r.data.thread.messages.length, 2); assert.equal(r.data.thread.messages[0].role, 'user'); assert.equal(r.data.thread.messages[1].role, 'assistant'); assert.equal(r.data.thread.messages[1].sources[0].title, 'Atlas launch plan'); assert.equal(r.data.thread.messages[1].verification.status, 'verified');
    r = await h.client.req('/api/usage'); assert.equal(r.data.usage.questionsUsed, 1);
  } finally { await h.close(); }
});

test('API keys authenticate public research, expose secret once, can be revoked', async () => {
  const h = await harness();
  try {
    await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'API User', email: 'api@example.com', password: 'a-strong-password' } });
    await h.client.req('/api/documents', { method: 'POST', body: { title: 'Policy handbook', content: 'Remote employees may work from abroad for 30 calendar days each year. Requests need manager approval.' } });
    let r = await h.client.req('/api/keys', { method: 'POST', body: { name: 'Integration key' } }); assert.equal(r.status, 201); assert.match(r.data.secret, /^vc_live_/); const secret = r.data.secret;
    r = await h.client.req('/api/keys'); assert.equal(r.data.keys.length, 1); assert.equal(r.data.keys[0].secret, undefined);
    r = await h.client.req('/api/v1/research', { method: 'POST', body: { question: 'How long can remote employees work abroad?' }, auth: `Bearer ${secret}` }); assert.equal(r.status, 200); assert.match(r.data.answer, /\[1\]/); assert.equal(r.data.sources[0].title, 'Policy handbook'); assert.equal(r.data.usage.questionsUsed, 1); assert.equal(r.data.verification.status, 'verified');
    r = await h.client.req('/api/v1/research', { method: 'POST', body: { question: 'test' }, auth: 'Bearer vc_live_not-a-real-key-at-all-123456789' }); assert.equal(r.status, 401);
    const id = (await h.client.req('/api/keys')).data.keys[0].id; r = await h.client.req(`/api/keys/${id}`, { method: 'DELETE' }); assert.equal(r.status, 204);
    r = await h.client.req('/api/v1/research', { method: 'POST', body: { question: 'How long can remote employees work abroad?' }, auth: `Bearer ${secret}` }); assert.equal(r.status, 401);
  } finally { await h.close(); }
});

test('validation and cleanup: empty sources fail cleanly, document deletion and chunking work', async () => {
  const h = await harness();
  try {
    await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Validation User', email: 'validate@example.com', password: 'a-strong-password' } });
    let r = await h.client.req('/api/documents', { method: 'POST', body: { title: 'Empty', content: '   ' } }); assert.equal(r.status, 400);
    r = await h.client.req('/api/research/stream', { method: 'POST', body: { question: 'What is our policy?' } }); assert.equal(r.status, 422); assert.equal(r.data.error.code, 'NO_SOURCES');
    r = await h.client.req('/api/documents', { method: 'POST', body: { title: 'Short memo', content: 'The office closes at 5 p.m. on Fridays.' } }); assert.equal(r.status, 201); const docId = r.data.document.id;
    r = await h.client.req(`/api/documents/${docId}`, { method: 'DELETE' }); assert.equal(r.status, 204); r = await h.client.req('/api/documents'); assert.equal(r.data.documents.length, 0);
    assert.ok(chunkText('One paragraph. '.repeat(150)).length >= 1); assert.equal(chunkText('  ').length, 0);
  } finally { await h.close(); }
});


test('API blocks an unsupported claim and returns the partial verification report', async () => {
  async function* draft() { yield 'Northstar will launch on 14 March 2027 [1]. The launch budget is CAD 999,999 [1].'; }
  async function verifier({ claims, chunks }) {
    const passage = chunks[0].content;
    return claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: /999,999/.test(c.text) ? 'unsupported' : 'supported', evidenceQuote: /999,999/.test(c.text) ? '' : passage.slice(passage.indexOf('Northstar will launch'), passage.indexOf('Northstar will launch') + 46) })));
  }
  const h = await harness({ generateStream: draft, verifyClaims: verifier });
  try {
    await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Safety Lead', email: 'safety@example.com', password: 'a-strong-password' } });
    await h.client.req('/api/documents', { method: 'POST', body: { title: 'Northstar memo', content: 'Northstar will launch on 14 March 2027 in Montréal. The approved budget is CAD 120,000.' } });
    const r = await h.client.req('/api/research/stream', { method: 'POST', body: { question: 'When does Northstar launch and what is the budget?' } });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.data, /999,999/);
    assert.match(r.data, /14 March 2027/);
    const done = JSON.parse(r.data.split('event: done').pop().split('data: ')[1].trim());
    assert.equal(done.verification.status, 'partial');
    assert.equal(done.verification.keptClaims, 1);
    assert.equal(done.verification.removedClaims, 1);
    assert.ok(done.verification.citations.some(c => c.verdict === 'unsupported'));
    const thread = await h.client.req('/api/threads/' + done.threadId);
    assert.equal(thread.data.thread.messages[1].verification.status, 'partial');
    assert.doesNotMatch(thread.data.thread.messages[1].content, /999,999/);
  } finally { await h.close(); }
});

test('API fails closed and rolls back when the citation verifier is unavailable', async () => {
  async function verifier() { const error = new Error('verifier down'); error.code = 'AI_PROVIDER_ERROR'; throw error; }
  const h = await harness({ verifyClaims: verifier });
  try {
    await h.client.req('/api/auth/register', { method: 'POST', body: { name: 'Safety Lead', email: 'failclosed@example.com', password: 'a-strong-password' } });
    await h.client.req('/api/documents', { method: 'POST', body: { title: 'Northstar memo', content: 'Northstar will launch on 14 March 2027 in Montréal. The approved budget is CAD 120,000.' } });
    const r = await h.client.req('/api/research/stream', { method: 'POST', body: { question: 'When does Northstar launch?' } });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.data, /event: delta/);
    assert.match(r.data, /event: error/);
    assert.match(r.data, /Citation verification could not be completed/);
    assert.equal((await h.client.req('/api/usage')).data.usage.questionsUsed, 0);
  } finally { await h.close(); }
});
