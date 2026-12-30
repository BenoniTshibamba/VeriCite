import { verifyDraft } from './verification.mjs';

export async function runVerifiedAnswer({ question, chunks, history = [], generateStream, verifyClaims, onStage = null }) {
  if (typeof generateStream !== 'function') {
    const error = new Error('AI is not configured yet. Add GEMINI_API_KEY to .env and restart the server.');
    error.code = 'AI_NOT_CONFIGURED'; error.status = 503; throw error;
  }
  if (typeof onStage === 'function') onStage({ stage: 'draft', message: 'Generating a draft from retrieved passages…' });
  let draft = '';
  for await (const delta of generateStream({ question, chunks, history })) if (typeof delta === 'string') draft += delta;
  if (!draft.trim()) { const error = new Error('The AI provider returned an empty response.'); error.code = 'AI_EMPTY_RESPONSE'; error.status = 502; throw error; }
  if (typeof onStage === 'function') onStage({ stage: 'citations', message: 'Checking every cited claim against its passage…' });
  return verifyDraft(draft.trim(), { chunks, verifyClaims });
}
