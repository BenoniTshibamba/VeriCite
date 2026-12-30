import { fromBlob } from './db.mjs';

const STOP = new Set('a an and are as at be by for from how i in is it of on or that the this to was were what when where which who why with you your do does did can could should would about into our we they their them there than then also more most some any all not no yes if but its it\'s'.split(' '));

export function tokenize(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(t => t.length > 2 && !STOP.has(t));
}

function lexicalScore(queryTokens, content) {
  if (!queryTokens.length) return 0;
  const hay = String(content || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  let hits = 0;
  for (const token of new Set(queryTokens)) {
    const matches = hay.split(token).length - 1;
    if (matches) hits += 1 + Math.min(matches - 1, 3) * 0.25;
  }
  return hits / new Set(queryTokens).size;
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export async function retrieveChunks(db, workspaceId, question, { embed = null, limit = 5 } = {}) {
  const rows = db.prepare(`SELECT c.id, c.document_id, c.ordinal, c.content, c.embedding, d.title, d.source_type, d.source_url, d.created_at
    FROM chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.workspace_id = ? AND d.status = 'ready' ORDER BY d.created_at ASC, c.ordinal ASC`).all(workspaceId);
  if (!rows.length) return [];
  let queryVector = null;
  if (typeof embed === 'function') { try { queryVector = await embed(question, 'RETRIEVAL_QUERY'); } catch { queryVector = null; } }
  const queryTokens = tokenize(question);
  const scored = rows.map(row => {
    const lexical = lexicalScore(queryTokens, row.title + ' ' + row.content);
    const stored = queryVector ? fromBlob(row.embedding) : null;
    const semantic = stored ? Math.max(0, cosine(queryVector, stored)) : null;
    const score = semantic !== null ? (semantic * 0.82) + (Math.min(lexical, 1) * 0.18) : lexical;
    return { row, score, semantic, lexical };
  });
  scored.sort((a, b) => b.score - a.score || b.lexical - a.lexical || a.row.id - b.row.id);
  const positive = scored.filter(s => s.score > 0.0001);
  const picked = (positive.length ? positive : scored).slice(0, limit);
  return picked.map((s, i) => ({
    number: i + 1, chunkId: s.row.id, documentId: s.row.document_id, ordinal: s.row.ordinal,
    title: s.row.title, sourceType: s.row.source_type, sourceUrl: s.row.source_url,
    content: s.row.content, excerpt: s.row.content.length > 300 ? s.row.content.slice(0, 300).trimEnd() + '…' : s.row.content,
    score: Number(s.score.toFixed(4)), semantic: s.semantic === null ? null : Number(s.semantic.toFixed(4)), lexical: Number(s.lexical.toFixed(4)),
  }));
}
