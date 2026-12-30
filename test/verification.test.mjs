import test from 'node:test';
import assert from 'node:assert/strict';
import { extractClaims, verifyDraft, REFUSAL_MESSAGE, normalizeForQuote } from '../src/verification.mjs';

const chunks = [
  { number: 1, title: 'Northstar launch plan', content: 'Northstar will launch on 14 March 2027 in Montréal. The approved budget is CAD 120,000.' },
  { number: 2, title: 'Pricing committee memo', content: 'The standard price is CAD 49 per seat per month.' },
];

test('claim extraction keeps sentence-level citations and ignores headings and lead-ins', () => {
  const draft = '## Launch\n\nThe sources point to three risks:\n- Northstar will launch on **14 March 2027** in Montréal [1].\n- The standard price is CAD 49 per seat [2][3].\nThe office closes at 5 p.m.';
  const claims = extractClaims(draft);
  assert.equal(claims.length, 3);
  assert.deepEqual(claims[0].citations, [1]);
  assert.equal(claims[0].text, 'Northstar will launch on 14 March 2027 in Montréal.');
  assert.deepEqual(claims[1].citations, [2, 3]);
  assert.deepEqual(claims[2].citations, []);
  assert.match(claims[2].text, /office closes/);
});

test('a supported cited claim survives verification', async () => {
  const draft = 'Northstar will launch on **14 March 2027** in Montréal [1].\n- The standard price is CAD 49 per seat [2].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({
    id: c.id + ':' + number,
    verdict: 'supported',
    evidenceQuote: number === 1 ? 'Northstar will launch on 14 March 2027 in Montréal.' : 'The standard price is CAD 49 per seat per month.',
  })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.verification.status, 'verified');
  assert.equal(out.verification.keptClaims, 2);
  assert.equal(out.verification.removedClaims, 0);
  assert.match(out.answer, /\[1\]/);
  assert.match(out.answer, /\[2\]/);
  assert.deepEqual(out.verification.citations.map(c => c.verdict), ['supported', 'supported']);
});

test('unsupported claim is dropped before the answer is returned', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1]. The launch budget is CAD 999,999 [1].';
  const verify = async ({ claims }) => {
    const results = [];
    for (const c of claims) for (const number of c.citations) {
      results.push({ id: c.id + ':' + number, verdict: /999,999/.test(c.text) ? 'unsupported' : 'supported', evidenceQuote: /999,999/.test(c.text) ? '' : 'Northstar will launch on 14 March 2027 in Montréal.' });
    }
    return results;
  };
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.verification.status, 'partial');
  assert.equal(out.verification.keptClaims, 1);
  assert.equal(out.verification.removedClaims, 1);
  assert.match(out.answer, /14 March 2027/);
  assert.doesNotMatch(out.answer, /999,999/);
  assert.doesNotMatch(out.answer, /\[1\].*\[1\]/);
  assert.equal(out.verification.removed[0].claim, 'The launch budget is CAD 999,999.');
});

test('a supported verdict with a fabricated evidence quote fails closed', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar was founded in 1999 in Toronto.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.answer, REFUSAL_MESSAGE);
  assert.equal(out.verification.status, 'refused');
  assert.equal(out.verification.citations[0].verdict, 'unsupported');
  assert.equal(out.verification.citations[0].reason, 'evidence_quote_not_in_cited_passage');
  assert.equal(out.verification.version, 'claim-check-v1');
});

test('a failed second citation is stripped while the supported citation remains', async () => {
  const draft = 'The approved budget is CAD 120,000 [1][2].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: number === 1 ? 'supported' : 'partial', evidenceQuote: number === 1 ? 'The approved budget is CAD 120,000.' : 'The standard price is CAD 49 per seat per month.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.match(out.answer, /\[1\]/);
  assert.doesNotMatch(out.answer, /\[2\]/);
  assert.equal(out.verification.status, 'verified');
  assert.equal(out.verification.citations.find(c => c.number === 2).verdict, 'partial');
});

test('an uncited factual sentence is removed, not displayed', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1]. In addition, the office closes at 5 p.m. on Fridays.';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar will launch on 14 March 2027 in Montréal.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.match(out.answer, /14 March 2027/);
  assert.doesNotMatch(out.answer, /office closes/);
  assert.equal(out.verification.status, 'partial');
  assert.equal(out.verification.removedClaims, 1);
  assert.equal(out.verification.removed[0].reason, 'missing_citation');
});

test('no verifier means no answer is rendered', async () => {
  await assert.rejects(() => verifyDraft('Northstar will launch on 14 March 2027 [1].', { chunks, verifyClaims: null }), (error) => error.code === 'VERIFIER_UNAVAILABLE' && error.status === 503);
});

test('quote matching tolerates whitespace and punctuation typography only', () => {
  assert.equal(normalizeForQuote('  “CAD 120,000”\n budget '), '"cad 120,000" budget');
});

test('short uncited claim is removed, not exempt', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1]. Revenue doubled.';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar will launch on 14 March 2027 in Montréal.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.doesNotMatch(out.answer, /Revenue doubled/);
});

test('trivial evidence quote does not pass', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'launch' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.answer, REFUSAL_MESSAGE);
});

test('quote without the claimed number does not pass', async () => {
  const draft = 'The approved budget is CAD 120,000 [1].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar will launch on 14 March 2027 in Montréal.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.answer, REFUSAL_MESSAGE);
});

test('unverified table and code content is stripped', async () => {
  const draft = 'Northstar will launch on 14 March 2027 [1].\n| Revenue | 999 |\n```\nsecret claim\n```';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'Northstar will launch on 14 March 2027 in Montréal.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.doesNotMatch(out.answer, /999|secret claim/);
});

test('a quote missing one of several claimed numbers does not pass', async () => {
  const draft = 'The approved budget is CAD 120,000 for 2027 [1].';
  const verify = async ({ claims }) => claims.flatMap(c => c.citations.map(number => ({ id: c.id + ':' + number, verdict: 'supported', evidenceQuote: 'The approved budget is CAD 120,000.' })));
  const out = await verifyDraft(draft, { chunks, verifyClaims: verify });
  assert.equal(out.answer, REFUSAL_MESSAGE);
});
