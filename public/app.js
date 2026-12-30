(() => {
  'use strict';
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (ms) => { if (!ms) return '—'; const d = new Date(Number(ms)); return d.toLocaleDateString('en', { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); };
  const fmtBytes = (n) => { n = Number(n) || 0; return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`; };
  const state = { user: null, workspace: null, usage: null, ai: null, view: 'research', docs: [], threads: [], currentThread: null, messages: [], sources: [], busy: false, keys: [], newSecret: '', verification: null };

  const authView = $('#auth-view'), appView = $('#app-view'), messagesEl = $('#messages'), sourcesEl = $('#sources-list'), docsEl = $('#documents-list'), keysEl = $('#keys-list'), threadsEl = $('#recent-threads'), questionInput = $('#question-input'), sendBtn = $('#send-btn'), sourceDialog = $('#source-dialog');

  async function api(path, options = {}) {
    const opts = { method: options.method || 'GET', credentials: 'same-origin', headers: {} };
    if (options.body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(options.body); }
    let response;
    try { response = await fetch(path, opts); } catch { throw Object.assign(new Error('Cannot reach the server. Check your connection.'), { code: 'NETWORK' }); }
    if (response.status === 204) return null;
    let data = null; try { data = await response.json(); } catch {}
    if (!response.ok) { const err = new Error(data?.error?.message || `Request failed (${response.status})`); err.status = response.status; err.code = data?.error?.code; throw err; }
    return data;
  }
  function toast(message, type = 'ok', ms = 3800) { const root = $('#toast-root'); const el = document.createElement('div'); el.className = `toast ${type === 'error' ? 'is-error' : ''}`; el.textContent = message; root.appendChild(el); setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(4px)'; setTimeout(() => el.remove(), 250); }, ms); }
  function buttonBusy(btn, busy) { if (!btn) return; if (!btn.dataset.label) btn.dataset.label = btn.textContent.trim(); btn.disabled = busy; const span = btn.querySelector('span'); if (span && busy) span.textContent = 'Working…'; else if (span) span.textContent = btn.dataset.label; }
  function showAlert(message) { const el = $('#auth-alert'); if (!message) { el.classList.add('hidden'); el.textContent = ''; return; } el.textContent = message; el.classList.remove('hidden'); }

  // ---------- Authentication ----------
  function setAuthMode(mode) {
    const login = mode === 'login'; $('#tab-login').classList.toggle('is-active', login); $('#tab-register').classList.toggle('is-active', !login); $('#tab-login').setAttribute('aria-selected', String(login)); $('#tab-register').setAttribute('aria-selected', String(!login));
    $('#login-form').classList.toggle('hidden', !login); $('#register-form').classList.toggle('hidden', login); $('#auth-title').textContent = login ? 'Welcome back.' : 'Make your sources useful.'; $('#auth-subtitle').textContent = login ? 'Sign in to open your research workspace.' : 'Create a private workspace. Your first 30 questions are on us.'; showAlert('');
  }
  $('#tab-login').addEventListener('click', () => setAuthMode('login')); $('#tab-register').addEventListener('click', () => setAuthMode('register'));
  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); showAlert(''); const form = event.currentTarget, btn = $('button[type=submit]', form); buttonBusy(btn, true);
    try { const data = await api('/api/auth/login', { method: 'POST', body: { email: $('#login-email').value, password: $('#login-password').value } }); form.reset(); await enterApp(data); }
    catch (error) { showAlert(error.message); } finally { buttonBusy(btn, false); }
  });
  $('#register-form').addEventListener('submit', async (event) => {
    event.preventDefault(); showAlert(''); const form = event.currentTarget, btn = $('button[type=submit]', form); buttonBusy(btn, true);
    try { const data = await api('/api/auth/register', { method: 'POST', body: { name: $('#register-name').value, email: $('#register-email').value, password: $('#register-password').value, workspaceName: $('#register-workspace').value } }); form.reset(); await enterApp(data); }
    catch (error) { showAlert(error.message); } finally { buttonBusy(btn, false); }
  });
  $('#logout-btn').addEventListener('click', async () => { try { await api('/api/auth/logout', { method: 'POST' }); } catch {} state.user = null; appView.classList.add('hidden'); authView.classList.remove('hidden'); setAuthMode('login'); closeSidebar(); });

  async function enterApp(data) {
    state.user = data.user; state.workspace = data.workspace; state.usage = data.usage; state.ai = data.ai;
    authView.classList.add('hidden'); appView.classList.remove('hidden');
    $('#user-name').textContent = state.user.name; $('#user-email').textContent = state.user.email; $('#user-avatar').textContent = (state.user.name || 'U').trim().charAt(0).toUpperCase(); $('#workspace-name').textContent = state.workspace.name;
    renderUsage(state.usage); renderAI();
    state.currentThread = null; state.messages = []; state.sources = []; state.verification = null;
    showView('research'); renderResearch(); renderSources(); autoResize();
    await Promise.all([loadDocuments(), loadThreads()]);
    const hash = window.location.hash.replace('#', '');
    if (hash.startsWith('thread-')) { const id = Number(hash.slice(7)); if (state.threads.some(t => Number(t.id) === id)) await openThread(id); }
    else if (['library', 'keys', 'usage'].includes(hash)) showView(hash);
    else if (!hash && state.threads.length) await openThread(state.threads[0].id);
  }
  async function restoreSession() { try { const data = await api('/api/auth/me'); await enterApp(data); } catch { authView.classList.remove('hidden'); appView.classList.add('hidden'); setAuthMode('login'); } }

  // ---------- Navigation & usage ----------
  const VIEW_TITLES = { research: 'Research', library: 'Sources', keys: 'API keys', usage: 'Usage' };
  function closeSidebar() { $('#sidebar').classList.remove('is-open'); $('#sidebar-scrim').classList.remove('is-open'); }
  function openSidebar() { $('#sidebar').classList.add('is-open'); $('#sidebar-scrim').classList.add('is-open'); }
  $('#menu-btn').addEventListener('click', openSidebar); $('#sidebar-close').addEventListener('click', closeSidebar); $('#sidebar-scrim').addEventListener('click', closeSidebar);
  $$('.nav-item').forEach(btn => btn.addEventListener('click', () => showView(btn.dataset.view)));
  $('#brand-home').addEventListener('click', (e) => { e.preventDefault(); if (!state.busy) showView('research'); });
  function showView(name) { if (!VIEW_TITLES[name]) return; state.view = name; $$('.nav-item').forEach(b => b.classList.toggle('is-active', b.dataset.view === name)); $$('.view').forEach(v => { const on = v.id === `view-${name}`; v.classList.toggle('hidden', !on); v.classList.toggle('is-active', on); }); $('#page-title').textContent = VIEW_TITLES[name]; document.title = `${VIEW_TITLES[name]} · VeriCite`; closeSidebar(); if (name === 'library') renderDocuments(); if (name === 'keys') loadKeys(); if (name === 'usage') { refreshUsage(); renderAI(); } if (name === 'research') { renderResearch(); renderSources(); } }
  function renderAI() { const ai = state.ai || { configured: false }; const pill = $('#ai-pill'); pill.classList.toggle('is-off', !ai.configured); pill.classList.toggle('is-live', Boolean(ai.configured)); $('span', pill).textContent = ai.configured ? `${ai.provider} · live` : 'AI setup needed'; const badge = $('#model-badge'); badge.classList.toggle('is-live', Boolean(ai.configured)); badge.classList.toggle('is-off', !ai.configured); badge.textContent = ai.configured ? 'Connected' : 'Not configured'; $('#model-info').textContent = ai.configured ? `${ai.provider} · ${ai.model} · ${ai.semanticRetrieval ? 'hybrid semantic + lexical retrieval' : 'lexical retrieval'} · ${ai.verification?.enabled ? `claim-level verification by ${ai.verification.model}` : 'verification unavailable'}. Answers are shown only after every cited claim passes its passage check.` : 'Add GEMINI_API_KEY to your .env file and restart the server to enable live, source-grounded answers.'; }
  function renderUsage(u) { if (!u) return; state.usage = u; const qp = Math.min(100, Math.round((u.questionsUsed / Math.max(1, u.questionsLimit)) * 100)); const dp = Math.min(100, Math.round((u.documentsUsed / Math.max(1, u.documentsLimit)) * 100)); const kp = Math.min(100, Math.round((u.apiKeysUsed / Math.max(1, u.apiKeysLimit)) * 100)); $('#mini-plan-name').textContent = `${u.plan.name} workspace`; $('#mini-usage').textContent = `${u.questionsUsed} / ${u.questionsLimit}`; $('#mini-progress').style.width = `${qp}%`; $('#top-usage').textContent = `${u.questionsUsed} / ${u.questionsLimit} questions`; $('#nav-doc-count').textContent = String(u.documentsUsed); $('#usage-plan-kicker').textContent = `${u.plan.name.toUpperCase()} WORKSPACE`; $('#usage-big-used').textContent = String(u.questionsUsed); $('#usage-big-limit').textContent = `/ ${u.questionsLimit} questions`; $('#usage-reset').textContent = `Allowance resets ${new Date(u.resetAt).toLocaleDateString('en', { month: 'long', day: 'numeric', year: 'numeric' })}.`; const ring = $('#usage-ring-value'); const c = 2 * Math.PI * 50; ring.style.strokeDashoffset = String(c * (1 - qp / 100)); $('#usage-ring-label').textContent = `${qp}%`; $('#stat-questions').textContent = `${u.questionsUsed} / ${u.questionsLimit}`; $('#stat-questions-bar').style.width = `${qp}%`; $('#stat-docs').textContent = `${u.documentsUsed} / ${u.documentsLimit}`; $('#stat-docs-bar').style.width = `${dp}%`; $('#stat-keys').textContent = `${u.apiKeysUsed} / ${u.apiKeysLimit}`; $('#stat-keys-bar').style.width = `${kp}%`; }
  async function refreshUsage() { try { const data = await api('/api/usage'); if (data.ai) state.ai = data.ai; renderUsage(data.usage); renderAI(); } catch {} }

  // ---------- Research ----------
  function autoResize() { questionInput.style.height = 'auto'; questionInput.style.height = `${Math.min(questionInput.scrollHeight, 190)}px`; }
  questionInput.addEventListener('input', autoResize);
  questionInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  function renderMarkdown(raw, verification) {
    let text = esc(raw || '');
    const verified = new Set((verification?.citations || []).filter(c => c.verdict === 'supported').map(c => String(c.number)));
    const checked = Boolean(verification && verification.version);
    text = text.replace(/```([\s\S]*?)```/g, (_, code) => `<pre>${code.trim()}</pre>`);
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    text = text.replace(/\[(\d+)\]/g, (_, n) => `<button class="citation${checked && verified.has(n) ? ' is-verified' : ''}" type="button" data-cite="${n}" aria-label="${checked && verified.has(n) ? 'Verified citation ' : 'Citation '}${n}">[${n}]</button>`);
    return text.split(/\n{2,}/).filter(Boolean).map(block => {
      const lines = block.split('\n');
      if (lines.length && lines.every(l => /^[-•]\s+/.test(l.trim()))) return `<ul>${lines.map(l => `<li>${l.replace(/^[-•]\s+/, '')}</li>`).join('')}</ul>`;
      if (lines.length && lines.every(l => /^\d+[.)]\s+/.test(l.trim()))) return `<ol>${lines.map(l => `<li>${l.replace(/^\d+[.)]\s+/, '')}</li>`).join('')}</ol>`;
      if (/^#{1,3}\s+/.test(lines[0])) return `<h3>${lines[0].replace(/^#{1,3}\s+/, '')}</h3>${lines.length > 1 ? `<p>${lines.slice(1).join('<br>')}</p>` : ''}`;
      return `<p>${lines.join('<br>')}</p>`;
    }).join('');
  }
  function renderEmptyResearch() { messagesEl.innerHTML = `<div class="empty-research"><span class="empty-orbit"><svg><use href="#i-spark"/></svg></span><h1>What are we researching?</h1><p>${state.docs.length ? 'Your sources are indexed. Ask a specific question and I will answer with evidence.' : 'Add a document, notes or a web page first. Then ask a question and every answer will point back to your evidence.'}</p><div class="suggestion-row"><button type="button" class="suggestion" data-prompt="Summarize the key points across these sources.">Summarize the key points</button><button type="button" class="suggestion" data-prompt="What are the main risks or open questions?">Find risks &amp; gaps</button><button type="button" class="suggestion" data-prompt="What decisions do these sources support?">Support a decision</button></div></div>`; }
  function verificationHtml(v) {
    if (!v) return '';
    const supported = (v.citations || []).filter(c => c.verdict === 'supported').length;
    const claimWord = n => n === 1 ? 'claim' : 'claims';
    if (v.status === 'refused') { const reasons = [...new Set((v.removed || []).map(r => String(r.reason || 'unsupported').replace(/_/g, ' ')))].join('; '); return '<div class="verification-bar is-refused"><span class="verification-dot"></span><strong>Not shown as fact</strong><span>No claim passed the citation check' + (v.removedClaims ? ' · ' + v.removedClaims + ' draft ' + claimWord(v.removedClaims) + ' blocked' : '') + (reasons ? ' — ' + reasons : '') + '.</span></div>'; }
    if (v.status === 'partial') return '<div class="verification-bar is-partial"><span class="verification-dot"></span><strong>Citations checked</strong><span>' + v.keptClaims + ' ' + claimWord(v.keptClaims) + ' verified · ' + v.removedClaims + ' ' + claimWord(v.removedClaims) + ' removed before display.</span></div>';
    return '<div class="verification-bar is-verified"><span class="verification-dot"></span><strong>Citations verified</strong><span>' + v.keptClaims + ' ' + claimWord(v.keptClaims) + ' checked against ' + supported + ' cited passage' + (supported === 1 ? '' : 's') + ' before display.</span></div>';
  }
  function messageHtml(m, index) {
    if (m.role === 'user') return '<div class="message message-user"><div class="user-bubble">' + esc(m.content) + '</div></div>';
    const streaming = m.streaming; const content = renderMarkdown(m.content, m.verification) || (streaming ? '<span class="answer-loading"><i></i><i></i><i></i></span>' : '');
    const phase = m.phase === 'verifying' ? 'verifying citations…' : 'reading your sources…';
    const label = streaming ? '<small>' + phase + '</small>' : '<small>source-grounded answer</small>';
    return '<div class="message message-assistant"><div class="message-avatar"><svg><use href="#i-spark"/></svg></div><div class="assistant-body"><div class="assistant-label">VeriCite ' + label + '</div><div class="answer-content" ' + (streaming ? 'id="streaming-answer"' : '') + '>' + content + '</div>' + verificationHtml(m.verification) + (m.error ? '<div class="message-error">' + esc(m.error) + '</div>' : '') + '</div></div>';
  }
  function renderResearch() { if (!state.messages.length) return renderEmptyResearch(); messagesEl.innerHTML = state.messages.map(messageHtml).join(''); }
  function renderSources() {
    const count = $('#evidence-count'); const list = state.sources || []; count.textContent = String(list.length);
    if (!list.length) { sourcesEl.innerHTML = '<div class="evidence-empty"><span class="evidence-empty-icon"><svg><use href="#i-link"/></svg></span><p>Citations from your answer will appear here.</p><small>Click a passage to see where it came from.</small></div>'; return; }
    const checks = new Map();
    for (const c of (state.verification?.citations || [])) if (c.verdict === 'supported' && !checks.has(Number(c.number))) checks.set(Number(c.number), c);
    sourcesEl.innerHTML = list.map(s => {
      const check = checks.get(Number(s.number));
      const badge = check ? '<span class="source-verified"><svg><use href="#i-check"/></svg>Verified</span>' : '';
      const body = check?.evidenceQuote ? '<p class="source-excerpt source-quote">“' + esc(check.evidenceQuote) + '”</p>' : '<p class="source-excerpt">' + esc(s.excerpt) + '</p>';
      return '<article class="source-card' + (check ? ' is-verified' : '') + '" data-cite="' + s.number + '" tabindex="0"><div class="source-card-top"><span class="source-num">' + s.number + '</span><span class="source-title">' + esc(s.title) + '</span>' + badge + '</div>' + body + '<div class="source-meta"><span>Passage ' + (s.passage || 1) + ' · ' + Math.round((Number(s.score) || 0) * 100) + '% match</span>' + (s.sourceUrl ? '<a class="source-link" href="' + esc(s.sourceUrl) + '" target="_blank" rel="noopener noreferrer">Open page ↗</a>' : '<span>' + esc(String(s.sourceType || 'text').toUpperCase()) + '</span>') + '</div></article>';
    }).join('');
  }
  function selectCitation(num) { $$('.citation').forEach(c => c.classList.toggle('is-active', c.dataset.cite === String(num))); $$('.source-card').forEach(c => c.classList.toggle('is-active', c.dataset.cite === String(num))); const card = $(`.source-card[data-cite="${num}"]`); if (card && window.innerWidth <= 900) card.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  messagesEl.addEventListener('click', (e) => { const cite = e.target.closest('.citation'); if (cite) selectCitation(cite.dataset.cite); const sug = e.target.closest('.suggestion'); if (sug) { questionInput.value = sug.dataset.prompt; autoResize(); questionInput.focus(); } });
  sourcesEl.addEventListener('click', (e) => { if (e.target.closest('.source-link')) return; const card = e.target.closest('.source-card'); if (card) selectCitation(card.dataset.cite); });
  sourcesEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { const card = e.target.closest('.source-card'); if (card) { e.preventDefault(); selectCitation(card.dataset.cite); } } });

  async function sendQuestion(question) {
    question = String(question || '').trim(); if (state.busy || !question) return;
    if (!state.docs.length) { toast('Add at least one source before asking a question.', 'error'); showView('library'); openSourceDialog('text'); return; }
    if (!state.ai?.configured) { toast('AI is not configured. Add GEMINI_API_KEY to .env and restart.', 'error', 5500); return; }
    state.busy = true; sendBtn.disabled = true; state.messages.push({ role: 'user', content: question }); state.messages.push({ role: 'assistant', content: '', streaming: true }); state.sources = []; state.verification = null; renderSources(); renderResearch(); questionInput.value = ''; autoResize(); window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
    const assistant = state.messages[state.messages.length - 1];
    try {
      const response = await fetch('/api/research/stream', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question, threadId: state.currentThread || undefined }) });
      if (!response.ok) { let data = null; try { data = await response.json(); } catch {} if (response.status === 401) { showAuthFromExpired(); return; } throw new Error(data?.error?.message || `Request failed (${response.status})`); }
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      const handleEvent = (eventName, data) => { if (eventName === 'meta') { state.currentThread = data.threadId; } else if (eventName === 'verifying') { assistant.phase = data.stage === 'citations' ? 'verifying' : 'generating'; renderResearch(); } else if (eventName === 'delta') { assistant.content += data.text || ''; const el = $('#streaming-answer'); if (el) el.innerHTML = renderMarkdown(assistant.content) || '<span class="answer-loading"><i></i><i></i><i></i></span>'; } else if (eventName === 'done') { assistant.streaming = false; assistant.phase = null; assistant.verification = data.verification || null; state.sources = data.sources || []; state.verification = assistant.verification; renderUsage(data.usage); renderSources(); loadThreads(); } else if (eventName === 'error') { throw new Error(data.message || 'The answer could not be completed.'); } };
      while (true) { const { value, done } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n'); let idx; while ((idx = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, idx); buffer = buffer.slice(idx + 2); let eventName = 'message', dataText = ''; for (const line of block.split('\n')) { if (line.startsWith('event:')) eventName = line.slice(6).trim(); else if (line.startsWith('data:')) dataText += line.slice(5).trim(); } if (dataText) { let parsed; try { parsed = JSON.parse(dataText); } catch { continue; } handleEvent(eventName, parsed); } } }
      if (assistant.streaming) { assistant.streaming = false; if (!assistant.content) assistant.error = 'The answer was interrupted before any text arrived.'; }
    } catch (error) { assistant.streaming = false; assistant.error = error.message || 'The answer could not be completed.'; }
    finally { state.busy = false; sendBtn.disabled = false; renderResearch(); renderSources(); if (state.messages.length) requestAnimationFrame(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' })); }
  }
  function showAuthFromExpired() { appView.classList.add('hidden'); authView.classList.remove('hidden'); setAuthMode('login'); showAlert('Your session expired. Please sign in again.'); }
  $('#composer').addEventListener('submit', (e) => { e.preventDefault(); sendQuestion(questionInput.value); });
  $('#new-research').addEventListener('click', () => { if (state.busy) { toast('Wait for the current answer to finish.', 'error'); return; } state.currentThread = null; state.messages = []; state.sources = []; state.verification = null; showView('research'); autoResize(); questionInput.focus(); });
  function renderThreads() { threadsEl.innerHTML = state.threads.length ? state.threads.slice(0, 6).map(t => `<button type="button" class="thread-link" data-thread-id="${t.id}" title="${esc(t.title)}">${esc(t.title)}</button>`).join('') : '<span class="recent-empty">Nothing saved yet.</span>'; }
  async function openThread(id) { if (state.busy) return; try { const data = await api(`/api/threads/${id}`); state.currentThread = data.thread.id; state.messages = data.thread.messages.map(m => ({ role: m.role, content: m.content, sources: m.sources || [], verification: m.verification || null })); const last = [...state.messages].reverse().find(m => m.role === 'assistant' && m.sources?.length); state.sources = last ? last.sources : []; state.verification = last ? (last.verification || null) : null; showView('research'); window.scrollTo({ top: 0 }); } catch (error) { toast(error.message, 'error'); } }
  threadsEl.addEventListener('click', async (e) => { const b = e.target.closest('.thread-link'); if (b) await openThread(Number(b.dataset.threadId)); });
  async function loadThreads() { try { const data = await api('/api/threads'); state.threads = data.threads || []; renderThreads(); } catch {} }

  // ---------- Sources library ----------
  async function loadDocuments() { try { const data = await api('/api/documents'); state.docs = data.documents || []; renderDocuments(); await refreshUsage(); } catch (error) { toast(error.message, 'error'); } }
  function renderDocuments() { const u = state.usage; $('#documents-summary').textContent = u ? `${state.docs.length} of ${u.documentsLimit} sources` : `${state.docs.length} sources`; if (!state.docs.length) { docsEl.innerHTML = '<div class="empty-list"><strong>Your library is empty.</strong><span>Add a text file, paste notes, or import a public web page to get started.</span></div>'; return; } docsEl.innerHTML = state.docs.map(d => `<div class="document-row"><span class="doc-icon"><svg><use href="${d.sourceType === 'url' ? '#i-link' : '#i-doc'}"/></svg></span><div class="doc-main"><div class="doc-title">${esc(d.title)}</div><div class="doc-meta"><span>${fmtBytes(d.byteSize)}</span><span>${d.chunks} passage${d.chunks === 1 ? '' : 's'}</span><span>${fmtDate(d.createdAt)}</span><span class="doc-badge ${d.indexMode === 'hybrid' ? '' : 'lexical'}">${d.indexMode === 'hybrid' ? 'Hybrid index' : 'Text index'}</span></div></div><button type="button" class="doc-delete" data-doc-id="${d.id}" aria-label="Delete ${esc(d.title)}" title="Delete source"><svg><use href="#i-trash"/></svg></button></div>`).join(''); }
  docsEl.addEventListener('click', async (e) => { const btn = e.target.closest('.doc-delete'); if (!btn) return; const doc = state.docs.find(d => d.id === Number(btn.dataset.docId)); if (!doc) return; if (!window.confirm(`Delete “${doc.title}” and its indexed passages?`)) return; try { await api(`/api/documents/${doc.id}`, { method: 'DELETE' }); toast('Source deleted.'); await loadDocuments(); } catch (error) { toast(error.message, 'error'); } });
  async function uploadFiles(fileList) { const files = Array.from(fileList || []); if (!files.length) return; for (const file of files) { const ext = (file.name.split('.').pop() || '').toLowerCase(); if (!['txt', 'md', 'markdown', 'csv'].includes(ext)) { toast(`${file.name}: only .txt, .md and .csv are supported.`, 'error'); continue; } if (file.size > (state.usage?.maxDocumentBytes || 1500000)) { toast(`${file.name} is larger than your plan's per-file limit.`, 'error'); continue; } try { toast(`Indexing ${file.name}…`, 'ok', 2400); const content = await file.text(); const sourceType = ext === 'md' || ext === 'markdown' ? 'markdown' : ext === 'csv' ? 'csv' : 'text'; await api('/api/documents', { method: 'POST', body: { title: file.name, content, sourceType } }); toast(`${file.name} added to your library.`); } catch (error) { toast(`${file.name}: ${error.message}`, 'error', 5200); } } await loadDocuments(); }
  $('#browse-files').addEventListener('click', () => $('#file-input').click()); $('#file-input').addEventListener('change', async (e) => { const files = e.target.files; await uploadFiles(files); e.target.value = ''; }); const dropzone = $('#dropzone'); ['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add('is-over'); })); ['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.remove('is-over'); })); dropzone.addEventListener('drop', e => uploadFiles(e.dataTransfer.files));

  function openSourceDialog(tab = 'text') { switchSourceTab(tab); if (!sourceDialog.open) sourceDialog.showModal(); if (tab === 'text') setTimeout(() => $('#source-title').focus(), 60); }
  function switchSourceTab(tab) { $$('.dialog-tab').forEach(t => t.classList.toggle('is-active', t.dataset.sourceTab === tab)); $('#text-source-form').classList.toggle('hidden', tab !== 'text'); $('#url-source-form').classList.toggle('hidden', tab !== 'url'); $('#file-source-panel').classList.toggle('hidden', tab !== 'file'); }
  $('#open-source-dialog').addEventListener('click', () => openSourceDialog('text')); $('#composer-add-source').addEventListener('click', () => openSourceDialog('text')); $('#close-source-dialog').addEventListener('click', () => sourceDialog.close()); $$('.dialog-tab').forEach(t => t.addEventListener('click', () => switchSourceTab(t.dataset.sourceTab))); sourceDialog.addEventListener('click', (e) => { if (e.target === sourceDialog) { const r = sourceDialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) sourceDialog.close(); } });
  $('#source-content').addEventListener('input', (e) => { $('#source-char-count').textContent = `${e.target.value.length.toLocaleString()} characters`; });
  $('#text-source-form').addEventListener('submit', async (e) => { e.preventDefault(); const form = e.currentTarget, btn = $('button[type=submit]', form); buttonBusy(btn, true); try { await api('/api/documents', { method: 'POST', body: { title: $('#source-title').value, content: $('#source-content').value, sourceType: 'text' } }); form.reset(); $('#source-char-count').textContent = '0 characters'; sourceDialog.close(); toast('Source added and indexed.'); await loadDocuments(); } catch (error) { toast(error.message, 'error', 5200); } finally { buttonBusy(btn, false); } });
  $('#url-source-form').addEventListener('submit', async (e) => { e.preventDefault(); const form = e.currentTarget, btn = $('button[type=submit]', form); buttonBusy(btn, true); try { await api('/api/documents/url', { method: 'POST', body: { url: $('#source-url').value, title: $('#source-url-title').value } }); form.reset(); sourceDialog.close(); toast('Web page fetched and indexed.'); await loadDocuments(); } catch (error) { toast(error.message, 'error', 5400); } finally { buttonBusy(btn, false); } });
  $('#dialog-browse').addEventListener('click', () => $('#file-input').click()); $$('.dialog-tab').forEach(t => { if (t.dataset.sourceTab === 'file') t.addEventListener('click', () => {}); });
  $('#file-input').addEventListener('change', () => { if (sourceDialog.open) sourceDialog.close(); });

  // ---------- API keys ----------
  async function loadKeys() { try { const data = await api('/api/keys'); state.keys = data.keys || []; renderKeys(); await refreshUsage(); } catch (error) { toast(error.message, 'error'); } }
  function renderKeys() { const u = state.usage; $('#keys-summary').textContent = u ? `${state.keys.length} of ${u.apiKeysLimit} active` : `${state.keys.length} active`; if (!state.keys.length) { keysEl.innerHTML = '<div class="empty-list"><strong>No API keys yet.</strong><span>Generate one to call VeriCite from your own applications.</span></div>'; return; } keysEl.innerHTML = state.keys.map(k => `<div class="key-row"><span class="key-icon"><svg><use href="#i-key"/></svg></span><div class="key-main"><div class="key-name">${esc(k.name)} <span class="key-prefix">${esc(k.prefix)}…</span></div><div class="key-meta">Created ${fmtDate(k.createdAt)} · ${k.lastUsedAt ? `Last used ${fmtDate(k.lastUsedAt)}` : 'Never used'}</div></div><button type="button" class="doc-delete revoke-key" data-key-id="${k.id}" title="Revoke key" aria-label="Revoke ${esc(k.name)}"><svg><use href="#i-trash"/></svg></button></div>`).join(''); }
  $('#key-form').addEventListener('submit', async (e) => { e.preventDefault(); const form = e.currentTarget, btn = $('button[type=submit]', form); buttonBusy(btn, true); try { const data = await api('/api/keys', { method: 'POST', body: { name: $('#key-name').value } }); state.newSecret = data.secret; $('#new-key-secret').textContent = data.secret; $('#new-key-box').classList.remove('hidden'); $('#key-name').value = ''; toast('API key generated. Copy it now.'); await loadKeys(); } catch (error) { toast(error.message, 'error'); } finally { buttonBusy(btn, false); } });
  $('#copy-key-btn').addEventListener('click', async () => { try { await navigator.clipboard.writeText(state.newSecret); toast('API key copied.'); } catch { const range = document.createRange(); range.selectNodeContents($('#new-key-secret')); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); toast('Key selected — press copy.'); } });
  keysEl.addEventListener('click', async (e) => { const btn = e.target.closest('.revoke-key'); if (!btn) return; const key = state.keys.find(k => k.id === Number(btn.dataset.keyId)); if (!key || !window.confirm(`Revoke “${key.name}”? Applications using it will stop working immediately.`)) return; try { await api(`/api/keys/${key.id}`, { method: 'DELETE' }); toast('API key revoked.'); await loadKeys(); } catch (error) { toast(error.message, 'error'); } });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', restoreSession); else restoreSession();
})();
