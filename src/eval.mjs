import crypto from 'node:crypto';
import { openDatabase, toBlob } from './db.mjs';
import { chunkText } from './ingest.mjs';
import { retrieveChunks } from './retrieval.mjs';
import { runVerifiedAnswer } from './pipeline.mjs';
import { extractClaims, isRefusalAnswer } from './verification.mjs';

export const DEFAULT_THRESHOLDS = Object.freeze({ minCitationPrecision: 0.95, minCitationRecall: 1, minRefusalAccuracy: 0.9, minAnswerRate: 0.8 });

export function looseText(value) {
  return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function indexDocuments(db, documents, embed) {
  const ts = Date.now();
  const ownerId = Number(db.prepare("INSERT INTO users(email, name, password_hash, created_at) VALUES (?,?,?,?)").run('eval@vericite.invalid', 'Evaluation Harness', 'not-a-login-account', ts).lastInsertRowid);
  const workspaceId = Number(db.prepare("INSERT INTO workspaces(owner_id, name, plan, created_at) VALUES (?,?,?,?)").run(ownerId, 'Northstar evaluation', 'pro', ts).lastInsertRowid);
  db.prepare("INSERT INTO memberships(user_id, workspace_id, role, created_at) VALUES (?,?,?,?)").run(ownerId, workspaceId, 'owner', ts);
  for (const document of documents) {
    const chunks = chunkText(document.content);
    const docId = Number(db.prepare('INSERT INTO documents(workspace_id, title, source_type, source_url, content, byte_size, status, index_mode, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(workspaceId, document.title, 'markdown', null, document.content, Buffer.byteLength(document.content, 'utf8'), 'ready', 'lexical', ts).lastInsertRowid);
    let vectors = 0;
    for (const chunk of chunks) {
      let embedding = null;
      if (typeof embed === 'function') { try { const v = await embed(chunk.content, 'RETRIEVAL_DOCUMENT'); if (Array.isArray(v) && v.length) { embedding = toBlob(v); vectors += 1; } } catch {} }
      db.prepare('INSERT INTO chunks(document_id, workspace_id, ordinal, content, token_count, embedding, created_at) VALUES (?,?,?,?,?,?,?)').run(docId, workspaceId, chunk.ordinal, chunk.content, chunk.tokenCount, embedding, ts);
    }
    if (vectors) db.prepare("UPDATE documents SET index_mode = 'hybrid' WHERE id = ?").run(docId);
  }
  return workspaceId;
}

function round(value) { return Number(Number(value || 0).toFixed(4)); }

export function scoreCitation(caseRecord, citation, chunks) {
  if (!caseRecord.answerable) return false;
  const chunk = (chunks || []).find(c => Number(c.number) === Number(citation.number));
  if (!chunk) return false;
  const expectedDocs = (caseRecord.expectedDocuments || []).map(looseText);
  const docOk = expectedDocs.includes(looseText(chunk.title));
  const claim = looseText(citation.claim);
  const terms = (caseRecord.expectedTerms || []).map(looseText).filter(Boolean);
  const factOk = terms.some(term => claim.includes(term));
  return docOk && factOk;
}

export function summarizeResults(records, thresholds = {}) {
  const gate = { ...DEFAULT_THRESHOLDS, ...thresholds };
  let totalCitations = 0, correctCitations = 0, totalClaims = 0, citedClaims = 0;
  let answerableTotal = 0, answerableAnswered = 0, unanswerableTotal = 0, unanswerableRefused = 0;
  let blockedCitations = 0, removedClaims = 0;
  for (const record of records) {
    for (const citation of record.citations || []) {
      totalCitations += 1;
      if (citation.correct) correctCitations += 1;
    }
    totalClaims += record.claims || 0;
    citedClaims += record.citedClaims || 0;
    blockedCitations += record.blockedCitations || 0;
    removedClaims += record.removedClaims || 0;
    if (record.answerable) { answerableTotal += 1; if (record.answered) answerableAnswered += 1; }
    else { unanswerableTotal += 1; if (record.refused) unanswerableRefused += 1; }
  }
  const metrics = {
    citationPrecision: round(totalCitations ? correctCitations / totalCitations : 0),
    citationRecall: round(totalClaims ? citedClaims / totalClaims : 0),
    refusalAccuracy: round(unanswerableTotal ? unanswerableRefused / unanswerableTotal : 1),
    answerRate: round(answerableTotal ? answerableAnswered / answerableTotal : 0),
    correctCitations, totalCitations, citedClaims, totalClaims,
    answerableAnswered, answerableTotal, unanswerableRefused, unanswerableTotal,
    blockedCitations, removedClaims,
  };
  const checks = {
    citationPrecision: metrics.citationPrecision >= gate.minCitationPrecision,
    citationRecall: metrics.citationRecall >= gate.minCitationRecall,
    refusalAccuracy: metrics.refusalAccuracy >= gate.minRefusalAccuracy,
    answerRate: metrics.answerRate >= gate.minAnswerRate,
  };
  const pipelineErrors = records.filter(r => r.status === 'error').length;
  return { metrics, thresholds: gate, checks, pipelineErrors, passed: Object.values(checks).every(Boolean) && pipelineErrors === 0 };
}

export async function runEvaluation({ datasetName = 'Evaluation set', datasetVersion = '1', documents = [], cases = [], generateStream, verifyClaims, embed = null, thresholds = {} }) {
  if (!Array.isArray(documents) || !documents.length) throw new Error('Evaluation requires at least one document.');
  if (!Array.isArray(cases) || !cases.length) throw new Error('Evaluation requires at least one test case.');
  const db = openDatabase(':memory:');
  const results = [];
  const startedAt = new Date().toISOString();
  try {
    const workspaceId = await indexDocuments(db, documents, embed);
    const delayMs = Number(process.env.EVAL_DELAY_MS ?? 3000);
    let firstCase = true;
    for (const testCase of cases) {
      if (!firstCase && delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      firstCase = false;
      const chunks = await retrieveChunks(db, workspaceId, testCase.question, { embed, limit: 5 });
      let outcome = null;
      let error = null;
      try {
        outcome = await runVerifiedAnswer({ question: testCase.question, chunks, history: [], generateStream, verifyClaims });
      } catch (err) { error = err.message || String(err); }
      const finalAnswer = outcome?.answer || '';
      const verification = outcome?.verification || null;
      const rendered = (verification?.citations || []).filter(c => c.verdict === 'supported').map(c => ({ ...c, correct: scoreCitation(testCase, c, chunks) }));
      const claims = extractClaims(finalAnswer);
      const cited = claims.filter(c => c.citations.length > 0);
      const refused = !error && (verification?.status === 'refused' || isRefusalAnswer(finalAnswer));
      const answered = !error && !refused;
      results.push({
        id: testCase.id, question: testCase.question, answerable: Boolean(testCase.answerable), expectedDocuments: testCase.expectedDocuments || [], expectedTerms: testCase.expectedTerms || [],
        status: error ? 'error' : (verification?.status || 'unknown'), error,
        answered, refused, answer: finalAnswer, draft: outcome?.draft || '', claims: claims.length, citedClaims: cited.length,
        citations: rendered, blockedCitations: (verification?.citations || []).filter(c => c.verdict !== 'supported').length + (verification?.removed || []).filter(r => r.reason === 'missing_citation').length,
        removedClaims: verification?.removedClaims || 0,
      });
    }
  } finally { db.close(); }
  const scored = summarizeResults(results, thresholds);
  const datasetHash = crypto.createHash('sha256').update(JSON.stringify({ documents, cases })).digest('hex').slice(0, 16);
  return { dataset: { name: datasetName, version: datasetVersion, hash: datasetHash, documents: documents.length, cases: cases.length }, startedAt, finishedAt: new Date().toISOString(), ...scored, results };
}

export function renderMarkdownReport(report) {
  const m = report.metrics;
  const pct = n => (Number(n) * 100).toFixed(1) + '%';
  const lines = [
    '# VeriCite evaluation report', '',
    '**Dataset:** ' + report.dataset.name + ' v' + report.dataset.version + ' (hash ' + report.dataset.hash + ')', '',
    '**Result:** ' + (report.passed ? 'PASS' : 'FAIL'), '',
    '| Metric | Score | Gate |', '| --- | ---: | ---: |',
    '| Citation precision | ' + pct(m.citationPrecision) + ' (' + m.correctCitations + '/' + m.totalCitations + ') | >= ' + pct(report.thresholds.minCitationPrecision) + ' |',
    '| Citation recall | ' + pct(m.citationRecall) + ' (' + m.citedClaims + '/' + m.totalClaims + ' claims cited) | >= ' + pct(report.thresholds.minCitationRecall) + ' |',
    '| Refusal accuracy | ' + pct(m.refusalAccuracy) + ' (' + m.unanswerableRefused + '/' + m.unanswerableTotal + ') | >= ' + pct(report.thresholds.minRefusalAccuracy) + ' |',
    '| Answer rate | ' + pct(m.answerRate) + ' (' + m.answerableAnswered + '/' + m.answerableTotal + ') | >= ' + pct(report.thresholds.minAnswerRate) + ' |', '',
    'Blocked unsupported citations: **' + m.blockedCitations + '**. Claims removed before display: **' + m.removedClaims + '**. Pipeline errors: **' + report.pipelineErrors + '**.', '',
    '## Per-question results', '', '| ID | Type | Status | Correct citations | Total citations |', '| --- | --- | --- | ---: | ---: |'
  ];
  for (const r of report.results) {
    const correct = (r.citations || []).filter(c => c.correct).length;
    lines.push('| ' + r.id + ' | ' + (r.answerable ? 'answerable' : 'unanswerable') + ' | ' + r.status + ' | ' + correct + ' | ' + (r.citations || []).length + ' |');
  }
  lines.push('', '---', '', 'Build with love and caffeine by BB24', '');
  return lines.join('\n');
}
