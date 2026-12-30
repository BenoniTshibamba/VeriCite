import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openDatabase } from '../src/db.mjs';
import { createApp } from '../src/app.mjs';
import { embedText, streamAnswer, verifyClaims, aiStatus } from '../src/ai.mjs';

const db = openDatabase(':memory:');
const server = createApp({ db, embed: embedText, generateStream: streamAnswer, verifyClaims, aiStatus });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
try {
  const health = await fetch(base + '/api/health');
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  const page = await fetch(base + '/');
  assert.match(await page.text(), /VeriCite/);
  const registered = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Smoke Test', email: 'smoke@example.com', password: 'a-strong-password' }) });
  assert.equal(registered.status, 201);
  const cookie = registered.headers.get('set-cookie').split(';')[0];
  const added = await fetch(base + '/api/documents', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Smoke memo', content: 'The smoke test verifies that source ingestion and persistence are working.' }) });
  assert.equal(added.status, 201);
  const doc = await added.json();
  assert.equal(doc.document.status, 'ready');
  const asked = await fetch(base + '/api/research/stream', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What is working?' }) });
  if (healthBody.ai.configured) assert.equal(asked.status, 200);
  else { assert.equal(asked.status, 503); assert.equal((await asked.json()).error.code, 'AI_NOT_CONFIGURED'); }
  console.log(`Smoke passed: health, static UI, account, source indexing${healthBody.ai.configured ? ', live AI' : ', safe AI-not-configured guard'}`);
} finally { await new Promise(resolve => server.close(resolve)); db.close(); }
