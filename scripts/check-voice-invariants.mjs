#!/usr/bin/env node
/**
 * CI Guard — Mobile Microphone & Security Invariants
 * Fails the build if any regression re-introduces parallel getUserMedia on mobile,
 * removes compatibility persistence, desyncs public/ vs backend/app/static/, or weakens Firestore rules.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const failures = [];
const ok = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  console.error(`  FAIL  ${msg}`);
  failures.push(msg);
};

function hashFile(relPath) {
  const full = path.join(root, relPath);
  if (!fs.existsSync(full)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
}

console.log('Checking TalkFlow voice & security invariants...\n');

// 1. Frontend copy parity (public/ is single source of truth)
for (const [a, b] of [
  ['public/index.html', 'backend/app/static/index.html'],
  ['public/firebase-config.js', 'backend/app/static/firebase-config.js'],
]) {
  const ha = hashFile(a);
  const hb = hashFile(b);
  if (ha && hb && ha === hb) ok(`Parity verified: ${a} === ${b}`);
  else fail(`Desync detected between ${a} and ${b} (run: npm run sync:frontend)`);
}

const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const lines = html.split(/\r?\n/);

// 2. Single source of truth MicPolicy & telemetry present
if (/const\s+MicPolicy\s*=\s*\{/.test(html) && /allowParallelRecorder\s*\(\)/.test(html)) {
  ok('MicPolicy.allowParallelRecorder() defined');
} else {
  fail('MicPolicy.allowParallelRecorder() is missing in public/index.html');
}

if (/async\s+function\s+primeMicPermissionOnce\s*\(\)/.test(html)) {
  ok('primeMicPermissionOnce() defined for mobile first-time permission handoff');
} else {
  fail('primeMicPermissionOnce() is missing in public/index.html');
}

if (/const\s+MicTelemetry\s*=\s*\{/.test(html)) {
  ok('MicTelemetry buffer defined');
} else {
  fail('MicTelemetry is missing in public/index.html');
}

// 3. Forbidden wipe of compatibility flag on startup (root cause R1)
if (html.includes("localStorage.removeItem('sf_no_parallel_rec')") || html.includes('localStorage.removeItem("sf_no_parallel_rec")')) {
  fail("Forbidden startup wipe found: localStorage.removeItem('sf_no_parallel_rec')");
} else {
  ok("No startup wipe of 'sf_no_parallel_rec'");
}

// 4. Every getUserMedia( call must live inside an allowlisted helper
const allowedGumContexts = ['ensureMicPermission', 'primeMicPermissionOnce', 'diagnoseMicrophone'];
const gumLines = [];
lines.forEach((line, idx) => {
  if (/getUserMedia\s*\(/.test(line)) {
    const windowText = lines.slice(Math.max(0, idx - 25), idx + 1).join('\n');
    const inAllowed = allowedGumContexts.some((fn) => new RegExp(`\\b${fn}\\s*\\(`).test(windowText));
    gumLines.push({ lineNo: idx + 1, inAllowed, text: line.trim() });
  }
});
const badGum = gumLines.filter((g) => !g.inAllowed);
if (badGum.length === 0 && gumLines.length > 0) {
  ok(`All ${gumLines.length} getUserMedia() call(s) are inside allowlisted helpers`);
} else {
  fail(`Unexpected getUserMedia() outside allowlisted helpers: ${JSON.stringify(badGum)}`);
}

// 5. Every parallel MediaRecorder( near SpeechRecognition must be guarded by MicPolicy / androidNoParallel
const mrLines = [];
lines.forEach((line, idx) => {
  if (/new\s+MediaRecorder\s*\(/.test(line)) {
    const windowText = lines.slice(Math.max(0, idx - 25), idx + 1).join('\n');
    const guarded =
      windowText.includes('MicPolicy.allowParallelRecorder()') ||
      windowText.includes('MicPolicy.allowSingleStreamRecorder()') ||
      windowText.includes('androidNoParallel') ||
      windowText.includes('useBackendAudio');
    mrLines.push({ lineNo: idx + 1, guarded, text: line.trim() });
  }
});
const unguardedMr = mrLines.filter((m) => !m.guarded);
if (unguardedMr.length === 0 && mrLines.length > 0) {
  ok(`All ${mrLines.length} MediaRecorder() instantiation(s) are properly guarded`);
} else {
  fail(`Unguarded MediaRecorder() found: ${JSON.stringify(unguardedMr)}`);
}

// 6. No old hardcoded test auto-execution left in production HTML
if (html.includes('npm_key_live_example_9876543210abc')) {
  fail('Demo auto-execution snippet (npm_key_live_example_...) is still present in public/index.html');
} else {
  ok('No demo conexion-key auto-execution in public/index.html');
}

// 7. Firestore rules security baseline checks
const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
if (/match\s+\/entitlements\/\{userId\}[\s\S]*?allow\s+write:\s*if\s+false;/.test(rules)) {
  ok('firestore.rules protects entitlements/{userId} as client read-only');
} else {
  fail('firestore.rules must enforce allow write: if false on entitlements/{userId}');
}

if (/match\s+\/roleplay_sessions\/\{sessionId\}/.test(rules)) {
  ok('firestore.rules includes roleplay_sessions/{sessionId}');
} else {
  fail('firestore.rules is missing roleplay_sessions/{sessionId}');
}

if (/match\s+\/usage\/\{dayId\}[\s\S]*?resource\.data\.roleplayCount\s*\+\s*1/.test(rules)) {
  ok('firestore.rules enforces monotonic +1 daily usage counter');
} else {
  fail('firestore.rules must enforce monotonic +1 increments on usage/{dayId}');
}

if (/match\s+\/admin_content\/\{docId\}[\s\S]*?isAdmin\(\)/.test(rules)) {
  ok('firestore.rules restricts admin_content/{docId} to isAdmin()');
} else {
  fail('firestore.rules must restrict admin_content/{docId} to isAdmin()');
}

// 8. firebase.json must not hide .well-known/assetlinks.json and must prevent HTML stale cache
const fbJson = fs.readFileSync(path.join(root, 'firebase.json'), 'utf8');
if (fbJson.includes('no-cache') && !fbJson.includes('"**/.*"')) {
  ok('firebase.json sets no-cache headers and allows .well-known');
} else {
  fail('firebase.json must allow .well-known (do not ignore "**/.*") and set Cache-Control: no-cache for index.html/sw.js');
}

console.log('');
if (failures.length > 0) {
  console.error(`Invariant check FAILED with ${failures.length} issue(s).`);
  process.exit(1);
}
console.log('All voice & security invariants PASSED.');
