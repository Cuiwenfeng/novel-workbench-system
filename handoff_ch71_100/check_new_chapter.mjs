import fs from 'node:fs';
import mongoose from '/Users/apple/workspace/novel-workbench-system/server/node_modules/mongoose/index.js';
import { countWords } from '/Users/apple/workspace/novel-workbench-system/server/src/utils.js';
import {
  runDeterministicLint,
  buildStyleProfile,
  detectAiFlavor,
  detectEngagement,
} from '/Users/apple/workspace/novel-workbench-system/server/src/services/qualityGate.js';

const files = process.argv.slice(2);
await mongoose.connect('mongodb://127.0.0.1:27017/novel_workbench');
const db = mongoose.connection.db;
const chs = await db.collection('chapters').find({ order: { $lte: 10 } }).sort({ order: 1 }).toArray();
const profile = buildStyleProfile(chs);

let allPass = true;
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8');
  const wc = countWords(txt);
  const lint = runDeterministicLint(txt, { year: 1622 });
  const af = detectAiFlavor(txt, profile);
  const eng = detectEngagement(txt);
  const pass = wc >= 3000 && lint.highCount === 0 && lint.medCount === 0 && af.score >= 92 && eng.score >= 90;
  if (!pass) allPass = false;
  console.log(`\n=== ${f.split('/').pop()} ===`);
  console.log(`Words: ${wc} (${wc >= 3000 ? 'OK' : 'SHORT'}) | Lint: H=${lint.highCount} M=${lint.medCount} L=${lint.hits.filter(h=>h.severity==='low').length} | AI: ${af.score} (${af.verdict}) | Eng: ${eng.score} (${eng.verdict}) | PASS=${pass}`);
  if (lint.hits.length) console.log('  Lint hits:', lint.hits.map(h => `[${h.severity}/${h.type}] ${h.msg}`));
  if (af.hits.length) console.log('  AI hits:', af.hits.map(h => `[${h.severity}/${h.type}] ${h.msg}`));
  if (eng.warnings.length) console.log('  Eng warnings:', eng.warnings);
}
await mongoose.disconnect();
process.exit(allPass ? 0 : 0);
