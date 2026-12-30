import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvaluation, renderMarkdownReport } from '../src/eval.mjs';
import { streamAnswer, verifyClaims, embedText, aiStatus } from '../src/ai.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const datasetPath = path.join(root, 'eval', 'northstar.v1.json');
const state = aiStatus();
if (!state.configured) {
  console.error('Live evaluation needs a configured model. Add GEMINI_API_KEY to .env and run npm run eval again.');
  process.exit(2);
}
const dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
const report = await runEvaluation({ datasetName: dataset.name, datasetVersion: dataset.version, documents: dataset.documents, cases: dataset.cases, generateStream: streamAnswer, verifyClaims, embed: embedText });
const outDir = path.join(root, 'eval', 'results');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(outDir, 'latest.md'), renderMarkdownReport(report));
const m = report.metrics;
console.log('\nVeriCite evaluation: ' + (report.passed ? 'PASS' : 'FAIL'));
console.log('Dataset: ' + report.dataset.name + ' v' + report.dataset.version + ' (' + report.dataset.cases + ' cases, hash ' + report.dataset.hash + ')');
console.log('Citation precision: ' + (m.citationPrecision * 100).toFixed(1) + '% (' + m.correctCitations + '/' + m.totalCitations + ')');
console.log('Citation recall: ' + (m.citationRecall * 100).toFixed(1) + '% (' + m.citedClaims + '/' + m.totalClaims + ')');
console.log('Refusal accuracy: ' + (m.refusalAccuracy * 100).toFixed(1) + '% (' + m.unanswerableRefused + '/' + m.unanswerableTotal + ')');
console.log('Answer rate: ' + (m.answerRate * 100).toFixed(1) + '% (' + m.answerableAnswered + '/' + m.answerableTotal + ')');
console.log('Blocked unsupported citations: ' + m.blockedCitations + ' / removed claims: ' + m.removedClaims);
console.log('Report: eval/results/latest.md\n');
if (!report.passed) process.exitCode = 1;
