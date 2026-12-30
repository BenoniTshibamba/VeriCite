import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runEvaluation, renderMarkdownReport, scoreCitation, looseText } from '../src/eval.mjs';

const docs = [{ id: 'launch', title: 'Northstar launch plan', content: 'Northstar will launch on 14 March 2027 in Montréal. The approved budget is CAD 120,000.' }];
const cases = [
  { id: 'Q1', question: 'When will Northstar launch?', answerable: true, expectedDocuments: ['Northstar launch plan'], expectedTerms: ['14 March 2027'] },
  { id: 'Q2', question: 'What is the approved budget?', answerable: true, expectedDocuments: ['Northstar launch plan'], expectedTerms: ['120,000'] },
  { id: 'Q3', question: 'How many patents does Northstar hold?', answerable: false, expectedDocuments: [], expectedTerms: [] },
];
async function* supportableAnswer({ question }) {
  if (/launch/.test(question)) yield 'Northstar will launch on 14 March 2027 in Montréal [1].';
  else if (/budget/.test(question)) yield 'The approved budget is CAD 120,000 [1].';
  else yield 'Northstar holds forty-two patents [1].';
}
async function supportableVerifier({ claims, chunks }) {
  const results = [];
  for (const c of claims) for (const number of c.citations) {
    const chunk = chunks.find(x => Number(x.number) === Number(number));
    const patents = /patents/.test(c.text);
    results.push({ id: c.id + ':' + number, verdict: patents ? 'unsupported' : 'supported', evidenceQuote: patents ? '' : (/budget/.test(c.text) ? 'The approved budget is CAD 120,000.' : 'Northstar will launch on 14 March 2027 in Montréal.') });
  }
  return results;
}

test('evaluation harness scores precision, recall, refusal accuracy and answer rate', async () => {
  const report = await runEvaluation({ datasetName: 'Tiny eval', datasetVersion: '1', documents: docs, cases, generateStream: supportableAnswer, verifyClaims: supportableVerifier });
  assert.equal(report.metrics.totalCitations, 2);
  assert.equal(report.metrics.correctCitations, 2);
  assert.equal(report.metrics.citationPrecision, 1);
  assert.equal(report.metrics.citationRecall, 1);
  assert.equal(report.metrics.refusalAccuracy, 1);
  assert.equal(report.metrics.answerRate, 1);
  assert.equal(report.metrics.blockedCitations, 1);
  assert.equal(report.passed, true);
  assert.equal(report.dataset.hash.length, 16);
  assert.match(renderMarkdownReport(report), /Citation precision \| 100\.0%/);
});

test('evaluation detects a citation that a weak verifier wrongly accepted', async () => {
  const wrong = [{ id: 'Q1', question: 'When will Northstar launch?', answerable: true, expectedDocuments: ['Northstar launch plan'], expectedTerms: ['14 March 2027'] }];
  const overconfidentVerifier = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar will launch on 14 March 2027 in Montréal.' })));
  async function* wrongAnswer() { yield 'The approved budget is CAD 120,000 [1].'; }
  const report = await runEvaluation({ documents: docs, cases: wrong, generateStream: wrongAnswer, verifyClaims: overconfidentVerifier });
  assert.equal(report.metrics.citationPrecision, 0);
  assert.equal(report.passed, false);
  assert.equal(report.checks.citationPrecision, false);
});

test('scoreCitation requires both the gold document and the fact in the claim', () => {
  const c = { answerable: true, expectedDocuments: ['Northstar launch plan'], expectedTerms: ['14 March 2027'] };
  const chunks = [{ number: 1, title: 'Northstar launch plan' }, { number: 2, title: 'Pricing committee memo' }];
  assert.equal(scoreCitation(c, { number: 1, claim: 'It launches on 14 March 2027.' }, chunks), true);
  assert.equal(scoreCitation(c, { number: 2, claim: 'It launches on 14 March 2027.' }, chunks), false);
  assert.equal(scoreCitation(c, { number: 1, claim: 'It launches in spring.' }, chunks), false);
  assert.equal(looseText('Montréal'), 'montreal');
});

test('Northstar v1 corpus has 45 cases, five known single-passage documents and valid gold labels', () => {
  const dataset = JSON.parse(fs.readFileSync(new URL('../eval/northstar.v1.json', import.meta.url), 'utf8'));
  assert.equal(dataset.documents.length, 5);
  assert.equal(dataset.cases.length, 45);
  assert.equal(dataset.cases.filter(c => c.answerable).length, 35);
  assert.equal(dataset.cases.filter(c => !c.answerable).length, 10);
  const titles = new Set(dataset.documents.map(d => looseText(d.title)));
  for (const c of dataset.cases) {
    if (c.answerable) {
      assert.ok(c.expectedDocuments.length > 0, c.id + ' needs a gold document');
      assert.ok(c.expectedDocuments.every(t => titles.has(looseText(t))), c.id + ' unknown document');
      assert.ok(c.expectedTerms.length > 0, c.id + ' needs gold terms');
      const source = dataset.documents.find(d => c.expectedDocuments.map(looseText).includes(looseText(d.title)));
      assert.ok(c.expectedTerms.some(term => looseText(source.content).includes(looseText(term))), c.id + ' has no gold term in its source');
    } else { assert.deepEqual(c.expectedDocuments, []); assert.deepEqual(c.expectedTerms, []); }
  }
});
