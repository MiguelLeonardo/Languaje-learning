#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const pairs = [
  ['public/index.html', 'backend/app/static/index.html'],
  ['public/firebase-config.js', 'backend/app/static/firebase-config.js'],
  ['public/miServicioDeIA.js', 'backend/app/static/miServicioDeIA.js'],
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12);
}

for (const [srcRel, dstRel] of pairs) {
  const src = path.join(root, srcRel);
  const dst = path.join(root, dstRel);
  if (!fs.existsSync(src)) {
    console.error(`[sync-frontend] Missing source: ${srcRel}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log(`[sync-frontend] ${srcRel} -> ${dstRel} (sha256=${sha256(dst)})`);
}
