import { config } from './src/config.mjs';
import { openDatabase } from './src/db.mjs';
import { createApp } from './src/app.mjs';
import { embedText, streamAnswer, verifyClaims, aiStatus } from './src/ai.mjs';

const db = openDatabase(config.dbPath);
const server = createApp({ db, embed: embedText, generateStream: streamAnswer, verifyClaims, aiStatus });
server.listen(config.port, () => {
  const state = aiStatus();
  console.log(`\n  VeriCite is running at http://localhost:${config.port}`);
  console.log(`  Storage: ${config.dbPath}`);
  console.log(`  AI: ${state.configured ? `${state.model} configured · citations checked by ${state.verification?.model || state.model}` : 'not configured — set GEMINI_API_KEY in .env'}\n`);
});
let closing = false;
function shutdown() { if (closing) return; closing = true; server.close(() => { try { db.close(); } catch {} process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
