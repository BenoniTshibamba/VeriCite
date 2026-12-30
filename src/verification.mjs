export const VERIFIER_VERSION = 'claim-check-v1';
export const REFUSAL_MESSAGE = "I couldn't find enough evidence in your sources to answer that question.";

const REFUSAL_PATTERN = /\b(?:not (?:in|found in|available in|supported by|enough)|no (?:relevant )?(?:information|evidence|data|answer|mention)|sources? (?:do not|don't|does not|doesn't|cannot|can't|fail to|lack)|cannot (?:answer|determine|confirm|find)|can't (?:answer|determine|confirm|find)|insufficient (?:evidence|information)|couldn't find (?:enough|any)|not enough (?:evidence|information))\b/i;

export function normalizeForQuote(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036\u00AB\u00BB]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function cleanClaimText(value) {
  return String(value || '')
    .replace(/\[\d+\]/g, '')
    .replace(/[*_\x60]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function pushClaim(claims, rawSlice, start) {
  const trimmed = String(rawSlice || '').trim().replace(/\u0001/g, '.');
  if (!trimmed) return;
  const leading = rawSlice.length - rawSlice.trimStart().length;
  const citations = [...new Set([...trimmed.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])).filter(Number.isInteger))];
  const text = cleanClaimText(trimmed);
  if (!text) return;
  if (!citations.length && (/:$/.test(text) || REFUSAL_PATTERN.test(text) || /^(here (?:are|is)|the following|below (?:are|is)|in summary|overall)[,\s]/i.test(text))) return;
  claims.push({ id: 'c' + (claims.length + 1), start: start + leading, end: start + leading + trimmed.length, raw: trimmed, text, citations });
}

export function extractClaims(answer) {
  const text = String(answer ?? '').replace(/\b(p|a)\.m\./gi, '$1\u0001m\u0001').replace(/\b(e\.g|i\.e)\./gi, m => m.replace(/\./g, '\u0001'));
  const claims = [];
  let offset = 0;
  let inFence = false;
  while (offset <= text.length) {
    let lineEnd = text.indexOf('\n', offset);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(offset, lineEnd);
    if (/^\s*\x60\x60\x60/.test(line)) { inFence = !inFence; offset = lineEnd + 1; continue; }
    if (inFence || !line.trim() || /^\s*#{1,6}\s/.test(line) || /^\s*\|/.test(line)) { offset = lineEnd + 1; continue; }
    const prefix = line.match(/^\s*(?:[-*\u2022]|\d+[.)])\s+/);
    const prefixLen = prefix ? prefix[0].length : 0;
    const content = line.slice(prefixLen);
    const contentStart = offset + prefixLen;
    const boundary = /[.!?]+["')\]]*\s+/g;
    let pos = 0;
    let match;
    while ((match = boundary.exec(content)) !== null) {
      const end = match.index + match[0].length;
      pushClaim(claims, content.slice(pos, end), contentStart + pos);
      pos = end;
    }
    if (pos < content.length) pushClaim(claims, content.slice(pos), contentStart + pos);
    offset = lineEnd + 1;
  }
  return claims;
}

export function isRefusalAnswer(answer) {
  const value = String(answer ?? '').trim();
  if (!value) return false;
  const citations = value.match(/\[\d+\]/g) || [];
  return citations.length === 0 && REFUSAL_PATTERN.test(value);
}

function normalizeCheckerResults(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.results)) return raw.results;
  return [];
}

function normalizeVerdict(value) {
  const v = String(value || '').trim().toLowerCase();
  if (['supported', 'support', 'yes', 'entailed', 'true'].includes(v)) return 'supported';
  if (['partial', 'partially', 'partly', 'partial support'].includes(v)) return 'partial';
  if (['unsupported', 'not supported', 'no', 'contradicted', 'false', 'none'].includes(v)) return 'unsupported';
  return '';
}

export function validateCheckerResults(claims, rawResults, chunks) {
  const normalized = normalizeCheckerResults(rawResults);
  const chunkByNumber = new Map((chunks || []).map(c => [String(c.number), c]));
  const resultByKey = new Map();
  for (const r of normalized) {
    if (!r || typeof r !== 'object') continue;
    if (r.id != null) resultByKey.set(String(r.id), r);
    if (r.claimId != null && r.number != null) resultByKey.set(String(r.claimId) + ':' + String(r.number), r);
  }
  const citations = [];
  const decisions = new Map();
  for (const claim of claims) {
    if (!claim.citations.length) {
      decisions.set(claim.id, { accepted: [], evaluated: [], reason: 'missing_citation' });
      continue;
    }
    const accepted = [];
    const evaluated = [];
    for (const number of claim.citations) {
      const chunk = chunkByNumber.get(String(number));
      const raw = resultByKey.get(claim.id + ':' + number) || null;
      let verdict = normalizeVerdict(raw?.verdict);
      let reason = String(raw?.reason || '').trim() || (raw ? '' : 'no_checker_result');
      let evidenceQuote = String(raw?.evidenceQuote || raw?.evidence_quote || '').trim();
      let quoteVerified = false;
      if (!chunk) { verdict = 'unsupported'; reason = 'citation_out_of_range'; evidenceQuote = ''; }
      else if (!verdict) { verdict = 'unsupported'; reason = reason || 'invalid_verdict'; evidenceQuote = ''; }
      else if (verdict === 'supported' || verdict === 'partial') {
        const quote = normalizeForQuote(evidenceQuote);
        const passage = normalizeForQuote(chunk.content);
        const claimNumbers = (claim.text.match(/\d[\d,.]*/g) || []).map(n => n.replace(/,/g, ''));
        const quoteNumbers = quote.replace(/,/g, '');
        const numbersOk = !claimNumbers.length || claimNumbers.some(n => quoteNumbers.includes(n.replace(/\.$/, '')));
        if (quote.length >= 20 && passage.includes(quote) && (verdict !== 'supported' || numbersOk)) quoteVerified = true;
        else { verdict = 'unsupported'; reason = 'evidence_quote_not_in_cited_passage'; evidenceQuote = ''; }
      }
      if (verdict === 'supported' && quoteVerified) accepted.push(number);
      const entry = { claimId: claim.id, claim: claim.text, number, title: chunk?.title || null, verdict, evidenceQuote: quoteVerified ? evidenceQuote : '', reason: reason || null };
      citations.push(entry);
      evaluated.push(entry);
    }
    decisions.set(claim.id, { accepted, evaluated });
  }
  return { citations, decisions };
}

function pruneAnswer(draft, claims, decisions) {
  let output = draft;
  const ordered = [...claims].sort((a, b) => b.start - a.start);
  for (const claim of ordered) {
    const accepted = new Set(decisions.get(claim.id)?.accepted || []);
    let slice = output.slice(claim.start, claim.end);
    if (!accepted.size) slice = '';
    else {
      for (const num of claim.citations) if (!accepted.has(num)) slice = slice.replace(new RegExp('\\[' + num + '\\]', 'g'), '');
      slice = slice.replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;:!?])/g, '$1');
    }
    output = output.slice(0, claim.start) + slice + output.slice(claim.end);
  }
  return output
    .replace(/^[ \t]*[-*\u2022]\s*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export async function verifyDraft(answer, { chunks = [], verifyClaims = null } = {}) {
  const draft = String(answer ?? '').trim()
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split('\n').filter(line => !/^\s*\|/.test(line)).join('\n').trim();
  const base = { version: VERIFIER_VERSION, status: 'refused', refusal: true, totalClaims: 0, keptClaims: 0, removedClaims: 0, citations: [], removed: [] };
  if (!draft) return { draft, answer: REFUSAL_MESSAGE, verification: { ...base, reason: 'empty_draft' } };
  if (isRefusalAnswer(draft)) return { draft, answer: draft, verification: { ...base, reason: 'model_refused' } };
  const claims = extractClaims(draft);
  if (!claims.length) return { draft, answer: REFUSAL_MESSAGE, verification: { ...base, reason: 'no_verifiable_claims' } };
  const citedClaims = claims.filter(c => c.citations.length > 0);
  let raw = [];
  if (citedClaims.length) {
    if (typeof verifyClaims !== 'function') {
      const error = new Error('Citation verification is not configured. Answers are blocked until a verifier is available.');
      error.code = 'VERIFIER_UNAVAILABLE'; error.status = 503; throw error;
    }
    try { raw = normalizeCheckerResults(await verifyClaims({ claims: citedClaims.map(c => ({ id: c.id, text: c.text, citations: c.citations })), chunks })); }
    catch (error) {
      if (error.code === 'AI_NOT_CONFIGURED' || error.code === 'AI_PROVIDER_ERROR') {
        const wrapped = new Error('Citation verification could not be completed. No answer was shown; please try again.');
        wrapped.code = 'VERIFIER_ERROR'; wrapped.status = 502; wrapped.detail = error.message; throw wrapped;
      }
      throw error;
    }
  }
  const { citations, decisions } = validateCheckerResults(claims, raw, chunks);
  const removed = [];
  for (const claim of claims) {
    const decision = decisions.get(claim.id);
    if (!(decision?.accepted?.length)) {
      const failed = (decision?.evaluated || []).find(e => e.verdict !== 'supported');
      removed.push({ claimId: claim.id, claim: claim.text, reason: failed?.reason || decision?.reason || 'unsupported' });
    }
  }
  const keptClaims = claims.filter(c => (decisions.get(c.id)?.accepted || []).length > 0).length;
  const clean = keptClaims ? pruneAnswer(draft, claims, decisions) : '';
  if (!keptClaims || !clean) {
    return { draft, answer: REFUSAL_MESSAGE, verification: { ...base, totalClaims: claims.length, removedClaims: claims.length, citations, removed, reason: 'all_claims_unsupported' } };
  }
  return { draft, answer: clean, verification: { version: VERIFIER_VERSION, status: keptClaims === claims.length ? 'verified' : 'partial', refusal: false, totalClaims: claims.length, keptClaims, removedClaims: claims.length - keptClaims, citations, removed } };
}
