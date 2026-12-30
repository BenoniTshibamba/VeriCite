const MAX_URL_BYTES = 2_000_000;

export function normalizeText(input) {
  return String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[\t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitLongParagraph(paragraph, maxChars) {
  const sentences = paragraph.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [paragraph];
  const parts = [];
  let buffer = '';
  for (const sentence of sentences) {
    const s = sentence.trim();
    if (!s) continue;
    if (s.length > maxChars) {
      if (buffer) { parts.push(buffer); buffer = ''; }
      for (let i = 0; i < s.length; i += maxChars) parts.push(s.slice(i, i + maxChars).trim());
    } else if ((buffer + ' ' + s).trim().length <= maxChars) {
      buffer = (buffer + ' ' + s).trim();
    } else {
      if (buffer) parts.push(buffer);
      buffer = s;
    }
  }
  if (buffer) parts.push(buffer);
  return parts;
}

export function chunkText(content, { maxChars = 1100, minChars = 180 } = {}) {
  const text = normalizeText(content);
  if (!text) return [];
  const paragraphs = text.split(/\n{2,}/).flatMap(p => p.length > maxChars ? splitLongParagraph(p, maxChars) : [p.trim()]).filter(Boolean);
  const chunks = [];
  let buffer = '';
  for (const paragraph of paragraphs) {
    if (!buffer) buffer = paragraph;
    else if ((buffer + '\n\n' + paragraph).length <= maxChars) buffer += '\n\n' + paragraph;
    else { chunks.push(buffer); buffer = paragraph; }
  }
  if (buffer) {
    if (chunks.length && buffer.length < minChars && (chunks[chunks.length - 1].length + buffer.length + 2) <= maxChars + 260) {
      chunks[chunks.length - 1] += '\n\n' + buffer;
    } else chunks.push(buffer);
  }
  return chunks.map((c, ordinal) => ({ ordinal, content: c.trim(), tokenCount: Math.max(1, Math.round(c.trim().length / 4)) })).filter(c => c.content);
}

function decodeEntities(s) {
  return s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function assertPublicHttpUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw Object.assign(new Error('Enter a valid http(s) URL.'), { status: 400, code: 'INVALID_URL' }); }
  if (!['http:', 'https:'].includes(url.protocol)) throw Object.assign(new Error('Only http and https URLs are supported.'), { status: 400, code: 'INVALID_URL' });
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const blocked = host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.endsWith('.local') || host.endsWith('.internal') || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (blocked) throw Object.assign(new Error('That address is private and cannot be fetched.'), { status: 400, code: 'PRIVATE_URL' });
  return url;
}

export async function fetchUrlText(value) {
  const initial = assertPublicHttpUrl(value);
  let response;
  try {
    response = await fetch(initial, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'VeriCiteBot/0.1 (+research workspace; contact site owner)' } });
  } catch { throw Object.assign(new Error('The page could not be reached. Check the URL and try again.'), { status: 422, code: 'FETCH_FAILED' }); }
  if (response.url) assertPublicHttpUrl(response.url);
  if (!response.ok) throw Object.assign(new Error(`The page returned HTTP ${response.status}.`), { status: 422, code: 'FETCH_FAILED' });
  const type = response.headers.get('content-type') || '';
  if (!/text\/html|text\/plain|text\/markdown|application\/xhtml\+xml/i.test(type)) throw Object.assign(new Error('That URL is not a readable text or HTML page.'), { status: 415, code: 'UNSUPPORTED_URL_TYPE' });
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length > MAX_URL_BYTES) throw Object.assign(new Error('The page is too large to import (2 MB max).'), { status: 413, code: 'SOURCE_TOO_LARGE' });
  const raw = buf.toString('utf8');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 180) : initial.hostname;
  if (/text\/plain|text\/markdown/i.test(type)) return { title, text: normalizeText(raw), sourceUrl: response.url || initial.href };
  const text = normalizeText(decodeEntities(raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ').replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6])>/gi, '\n\n').replace(/<br\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, ' ')));
  if (text.length < 40) throw Object.assign(new Error('No readable article text was found at that URL.'), { status: 422, code: 'EMPTY_SOURCE' });
  return { title: title || initial.hostname, text, sourceUrl: response.url || initial.href };
}
