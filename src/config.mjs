import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (key && !(key in process.env)) process.env[key] = value;
  }
}
const int = (name, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : fallback; };
export const config = {
  root: ROOT,
  publicDir: path.join(ROOT, 'public'),
  port: int('PORT', 8787),
  dbPath: process.env.VERICITE_DB ? path.resolve(ROOT, process.env.VERICITE_DB) : path.join(ROOT, 'data', 'vericite.db'),
  nodeEnv: process.env.NODE_ENV || 'development',
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  geminiKey: process.env.GEMINI_API_KEY || '',
  chatModel: process.env.GEMINI_CHAT_MODEL || 'gemini-2.5-flash',
  embedModel: process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-001',
  verifyModel: process.env.GEMINI_VERIFY_MODEL || process.env.GEMINI_CHAT_MODEL || 'gemini-2.5-flash',
};
export const PLANS = Object.freeze({
  free: Object.freeze({ id: 'free', name: 'Free', priceMonthly: 0, questionsPerMonth: 30, maxDocuments: 20, maxDocumentBytes: 1_500_000, maxApiKeys: 2 }),
  pro: Object.freeze({ id: 'pro', name: 'Pro', priceMonthly: 24, questionsPerMonth: 1000, maxDocuments: 300, maxDocumentBytes: 5_000_000, maxApiKeys: 10 }),
});
export function planFor(id) { return PLANS[id] || PLANS.free; }
