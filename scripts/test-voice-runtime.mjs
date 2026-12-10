#!/usr/bin/env node
/**
 * Fast, zero-dependency runtime test suite executing the REAL inline JS from public/index.html
 * inside an instrumented VM simulating both Android (Pixel 7) and Desktop Chrome.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 1. Validate all JSON configuration files
for (const rel of [
  'firebase.json',
  'public/manifest.webmanifest',
  'public/.well-known/assetlinks.json',
  'android/twa-manifest.json',
  'package.json',
]) {
  JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  console.log(`  JSON OK   ${rel}`);
}

// 2. Validate syntax of all inline scripts in public/index.html + sw.js
const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const scriptBlocks = [];
const scriptRe = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
let match;
while ((match = scriptRe.exec(html)) !== null) {
  const attrs = match[1] || '';
  const body = match[2] || '';
  if (/\bsrc\s*=/.test(attrs) || /importmap/i.test(attrs) || !body.trim()) continue;
  new vm.Script(body, { filename: `index-inline-${scriptBlocks.length}.js` });
  scriptBlocks.push(body);
}
new vm.Script(fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8'), { filename: 'public/sw.js' });
console.log(`  SYNTAX OK ${scriptBlocks.length} inline script(s) + public/sw.js`);

// Extract the main app script (largest inline block)
const mainAppScript = scriptBlocks.reduce((a, b) => (b.length > a.length ? b : a), '');

function createMockRuntime({ ua, hostname = 'shadowing-efcab.web.app', search = '', srMode = 'normal', isAdmin = false, singleStreamTranscript = null, initialStorage = {} }) {
  const storage = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    return {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      className: '',
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      setAttribute: () => {},
      removeAttribute: () => {},
      appendChild: () => {},
    };
  };
  for (const id of ['mic-btn', 'mic-label', 'mic-notice', 'warmup-mic-btn', 'warmup-mic-label', 'warmup-transcript-line', 'live-transcript-stream', 'live-dialog-status-badge', 'btn-toggle-live-mic']) {
    elements.set(id, makeEl(id));
  }

  const telemetry = {
    gumCallsDuringSR: 0,
    gumTotalCalls: 0,
    srStarts: 0,
    srActive: false,
    parallelRecorderStarted: false,
    abortedByGumConflict: false,
    ttsSpeakCalls: 0,
    submitted: [],
    warmupSubmitted: [],
  };

  let activeSR = null;

  class FakeSpeechRecognition {
    start() {
      telemetry.srStarts++;
      telemetry.srActive = true;
      activeSR = this;
      const attempt = telemetry.srStarts;

      if (srMode === 'normal') {
        setTimeout(() => {
          if (!telemetry.srActive || activeSR !== this) return;
          const res = [{ transcript: 'I combined Industrial Engineering with Cloud and ADK to stay updated', confidence: 0.95 }];
          res.isFinal = true;
          this.onresult && this.onresult({ results: [res] });
          setTimeout(() => {
            if (!telemetry.srActive || activeSR !== this) return;
            telemetry.srActive = false;
            this.onend && this.onend();
          }, 180);
        }, 60);
      } else if (srMode === 'retry-then-speak') {
        if (attempt === 1) {
          setTimeout(() => {
            if (!telemetry.srActive) return;
            this.onerror && this.onerror({ error: 'no-speech' });
            telemetry.srActive = false;
            this.onend && this.onend();
          }, 40);
        } else {
          setTimeout(() => {
            if (!telemetry.srActive) return;
            const res = [{ transcript: 'I stayed updated with Cloud and ADK', confidence: 0.94 }];
            res.isFinal = true;
            this.onresult && this.onresult({ results: [res] });
            setTimeout(() => {
              telemetry.srActive = false;
              this.onend && this.onend();
            }, 40);
          }, 40);
        }
      } else if (srMode === 'always-silent') {
        setTimeout(() => {
          if (!telemetry.srActive) return;
          this.onerror && this.onerror({ error: 'no-speech' });
          telemetry.srActive = false;
          this.onend && this.onend();
        }, 30);
      }
    }
    stop() {
      if (!telemetry.srActive) return;
      telemetry.srActive = false;
      setTimeout(() => { this.onend && this.onend(); }, 10);
    }
  }

  class FakeMediaRecorder {
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
    static isTypeSupported() { return true; }
    start() { this.state = 'recording'; telemetry.parallelRecorderStarted = true; }
    requestData() { this.ondataavailable && this.ondataavailable({ data: { size: 12 } }); }
    stop() { this.state = 'inactive'; this.onstop && this.onstop(); }
  }

  const fakeStream = {
    active: true,
    getTracks: () => [{ stop: () => {}, label: 'Fake Mic' }],
    getAudioTracks: () => [{ stop: () => {}, label: 'Fake Mic' }],
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL: Object.assign(URL, {
      createObjectURL: () => `blob:mock-user-audio-${Math.random().toString(36).slice(2, 8)}`,
      revokeObjectURL: () => {},
    }),
    URLSearchParams,
    Blob: class FakeBlob { constructor(parts, opts) { this.size = 24; this.type = opts?.type || 'audio/webm'; } },
    FormData: class {},
    Promise,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Set,
    Map,
    RegExp,
    Error,
    localStorage,
    navigator: {
      userAgent: ua,
      permissions: { query: async () => ({ state: 'granted' }) },
      mediaDevices: {
        getUserMedia: async () => {
          telemetry.gumTotalCalls++;
          if (telemetry.srActive) {
            telemetry.gumCallsDuringSR++;
            if (activeSR && /Android|Mobile/i.test(ua)) {
              telemetry.abortedByGumConflict = true;
              const sr = activeSR;
              setTimeout(() => {
                sr.onerror && sr.onerror({ error: 'aborted' });
                telemetry.srActive = false;
                sr.onend && sr.onend();
              }, 10);
            }
          }
          return fakeStream;
        },
      },
    },
    location: { hostname, search, protocol: 'https:' },
    document: {
      visibilityState: 'visible',
      getElementById: (id) => elements.get(id) || null,
      addEventListener: () => {},
      createElement: () => makeEl('dyn'),
      body: { appendChild: () => {} },
    },
    SpeechRecognition: FakeSpeechRecognition,
    webkitSpeechRecognition: FakeSpeechRecognition,
    MediaRecorder: FakeMediaRecorder,
    speechSynthesis: {
      speaking: false,
      pending: false,
      cancel: () => {},
      speak: () => { telemetry.ttsSpeakCalls++; },
      getVoices: () => [],
    },
    SpeechSynthesisUtterance: class FakeUtterance { constructor(t) { this.text = t; } },
    Audio: class FakeAudio {
      constructor(src) { this.src = src; this.paused = false; }
      play() { return Promise.resolve(); }
      pause() { this.paused = true; }
    },
    fetch: async () => ({ ok: false, status: 404, text: async () => 'offline', json: async () => ({}) }),
    SpeakFlowFirebase: {
      connected: singleStreamTranscript !== null,
      entitlement: { tier: isAdmin ? 'admin' : 'guest', isAdmin, isAnonymous: !isAdmin, dailyRoleplayLimit: 2, dailyRoleplayUsed: 0 },
      reportError: () => {},
      syncAttempt: () => {},
      syncSrsCard: () => {},
      syncRoleplay: () => {},
      ...(singleStreamTranscript !== null ? {
        transcribeUserAudio: async () => ({ ok: true, transcript: singleStreamTranscript, model: 'gemini-2.5-flash' }),
      } : {}),
    },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.dispatchEvent = () => {};
  sandbox.window.TALKFLOW_APP_BUILD = '2026.12.03-mic1';

  // Stub init() call at bottom so we control execution cleanly
  const patchedScript = mainAppScript.replace(/\binit\(\);\s*$/, '// init() deferred in test harness\n');
  const ctx = vm.createContext(sandbox);
  vm.runInContext(patchedScript, ctx, { filename: 'talkflow-app.js' });

  // Override submission hooks to capture outcomes cleanly
  vm.runInContext(`
    submitAttempt = async (exId, transcript, cardId) => { window.__submitted.push({ exId, transcript, cardId }); };
    submitWarmupSpoken = async (text) => { window.__warmupSubmitted.push(text); };
    updateLiveGapFill = () => {};
  `, ctx);
  sandbox.__submitted = telemetry.submitted;
  sandbox.__warmupSubmitted = telemetry.warmupSubmitted;

  return { ctx, sandbox, telemetry, elements };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

console.log('\nRunning runtime voice & security tests...\n');

// Test 1: Android normal exercise
{
  const { ctx, telemetry, elements } = createMockRuntime({ ua: ANDROID_UA, srMode: 'normal' });
  assert.equal(vm.runInContext('MicPolicy.isMobile()', ctx), true);
  assert.equal(vm.runInContext('MicPolicy.allowParallelRecorder()', ctx), false);

  await vm.runInContext(`recordWithMicrophone('ex-1', 'I combined Industrial Engineering with Cloud and ADK to stay updated', '')`, ctx);
  await wait(450);

  assert.equal(telemetry.gumCallsDuringSR, 0, 'Android must NEVER call getUserMedia while SR is active');
  assert.equal(telemetry.abortedByGumConflict, false);
  assert.equal(telemetry.parallelRecorderStarted, false);
  assert.equal(telemetry.submitted.length, 1);
  assert.match(telemetry.submitted[0].transcript, /Industrial Engineering/);
  assert.equal(elements.get('mic-notice').textContent, '');
  console.log('  PASS  Android Pixel 7: exercise recording succeeds with 0 parallel getUserMedia calls');
}

// Test 2: Android early no-speech retries automatically
{
  const { ctx, telemetry } = createMockRuntime({ ua: ANDROID_UA, srMode: 'retry-then-speak' });
  await vm.runInContext(`recordWithMicrophone('ex-2', 'I stayed updated with Cloud and ADK', '')`, ctx);
  await wait(650);

  assert.equal(telemetry.srStarts, 2, 'Expected 1 automatic retry after early no-speech');
  assert.equal(telemetry.gumCallsDuringSR, 0);
  assert.equal(telemetry.submitted.length, 1);
  console.log('  PASS  Android Pixel 7: early no-speech retries automatically and submits transcript');
}

// Test 3: Android offline fallback total silence stops cleanly after max 1 retry (2 starts total, no beep loop)
{
  const { ctx, telemetry, elements } = createMockRuntime({ ua: ANDROID_UA, srMode: 'always-silent' });
  await vm.runInContext(`recordWithMicrophone('ex-3', 'hello world', '')`, ctx);
  await wait(800);

  assert.equal(telemetry.srStarts, 2, 'Expected 1 initial start + max 1 bounded retry = 2');
  assert.equal(telemetry.gumCallsDuringSR, 0);
  assert.match(elements.get('mic-notice').textContent, /No detecté voz/i);
  console.log('  PASS  Android Pixel 7: offline fallback caps at 1 retry (zero beep loop) with clear message');
}

// Test 4: Android guided transformation warmup NEVER calls getUserMedia in parallel
{
  const { ctx, telemetry } = createMockRuntime({ ua: ANDROID_UA, srMode: 'normal' });
  vm.runInContext(`
    state.roleplaySession = {
      warmup: { step: 'transformation', transformationIdx: 0, transformationDrills: [{ prompt: 'Test', target: 'Test' }] }
    };
  `, ctx);
  await vm.runInContext(`recordWarmupTurn(false)`, ctx);
  await wait(450);

  assert.equal(telemetry.gumCallsDuringSR, 0, 'Warmup transformation must NEVER call getUserMedia on mobile');
  assert.equal(telemetry.parallelRecorderStarted, false);
  assert.equal(telemetry.warmupSubmitted.length, 1);
  console.log('  PASS  Android Pixel 7: transformation warmup succeeds with 0 parallel getUserMedia calls');
}

// Test 5: Desktop Chrome keeps parallel MediaRecorder working
{
  const { ctx, telemetry } = createMockRuntime({ ua: DESKTOP_UA, srMode: 'normal' });
  assert.equal(vm.runInContext('MicPolicy.isMobile()', ctx), false);
  assert.equal(vm.runInContext('MicPolicy.allowParallelRecorder()', ctx), true);

  await vm.runInContext(`recordWithMicrophone('ex-desk', 'I combined Industrial Engineering', '')`, ctx);
  await wait(450);

  assert.equal(telemetry.parallelRecorderStarted, true, 'Desktop should retain parallel MediaRecorder');
  console.log('  PASS  Desktop Chrome: parallel MediaRecorder remains active ("Mi voz" preserved)');
}

// Test 6: Production security — ?test=1 blocked for non-admin, allowed for admin
{
  const nonAdmin = createMockRuntime({ ua: DESKTOP_UA, hostname: 'shadowing-efcab.web.app', search: '?test=1', isAdmin: false });
  nonAdmin.sandbox.localStorage.setItem('sf_test_env', '1');
  assert.equal(vm.runInContext('isTestEnv()', nonAdmin.ctx), false, '?test=1 must be disabled for non-admin in production');

  const admin = createMockRuntime({ ua: DESKTOP_UA, hostname: 'shadowing-efcab.web.app', search: '?test=1', isAdmin: true });
  assert.equal(vm.runInContext('isTestEnv()', admin.ctx), true, 'Admin must be able to enable Dev/Test mode');
  console.log('  PASS  Security: isTestEnv() blocks non-admin in production and allows authenticated Admin');
}

// Test 7: Android continuous single-stream MediaRecorder captures REAL user voice with 0 SpeechRecognition conflicts
{
  const { ctx, telemetry } = createMockRuntime({
    ua: ANDROID_UA,
    srMode: 'normal',
    singleStreamTranscript: 'I use Work Breakdown Structures to avoid bottlenecks',
  });
  assert.equal(vm.runInContext('MicPolicy.allowSingleStreamRecorder()', ctx), true);
  assert.equal(vm.runInContext('MicPolicy.allowParallelRecorder()', ctx), false);

  const recPromise = vm.runInContext(`recordWithMicrophone('ex-mob-ss', 'I use Work Breakdown Structures to avoid bottlenecks', '')`, ctx);
  await wait(60);
  // Simulate user tapping to send
  vm.runInContext(`recordWithMicrophone('ex-mob-ss', 'I use Work Breakdown Structures to avoid bottlenecks', '')`, ctx);
  await recPromise;
  await wait(40);

  assert.equal(telemetry.srStarts, 0, 'Single-stream mobile mode must NOT start SpeechRecognition in parallel');
  assert.equal(telemetry.gumCallsDuringSR, 0);
  assert.equal(telemetry.submitted.length, 1);
  assert.match(telemetry.submitted[0].transcript, /Work Breakdown Structures/);
  const savedUrl = vm.runInContext('state.lastUserAudioUrl', ctx);
  assert.ok(savedUrl && savedUrl.startsWith('blob:'), 'Real user audio blob URL must be saved on mobile');
  console.log('  PASS  Android Pixel 7: single-stream capture saves real user audio URL with 0 SR conflicts/chimes');
}

// Test 8: Android Word Trainer single-stream saves real word audio URL & NEVER plays TTS as "Mi voz"
{
  const { ctx, telemetry } = createMockRuntime({
    ua: ANDROID_UA,
    srMode: 'normal',
    singleStreamTranscript: 'bottlenecks',
  });
  vm.runInContext(`
    renderActiveTab = async () => {};
    handleCorrectedWordTake = async () => {};
  `, ctx);

  const wordPromise = vm.runInContext(`recordSingleWord(0, 'bottlenecks', 'ex-1')`, ctx);
  await wait(60);
  vm.runInContext(`recordSingleWord(0, 'bottlenecks', 'ex-1')`, ctx);
  await wordPromise;
  await wait(40);

  assert.equal(telemetry.srStarts, 0, 'Word trainer single-stream must NOT start SpeechRecognition on mobile');
  const wordUrl = vm.runInContext('state.wordAudioUrls[0]', ctx);
  assert.ok(wordUrl && wordUrl.startsWith('blob:'), 'Word trainer must save real user audio URL on mobile');

  // Verify playSingleWordAudio NEVER triggers TTS when url is missing
  vm.runInContext(`state.wordTrainerTakes[1] = { exId: 'ex-1', word: 'tasks', url: null, heard: 'tasks' };`, ctx);
  assert.equal(vm.runInContext(`hasValidWordTake(1, 'ex-1', 'tasks')`, ctx), false);
  vm.runInContext(`playSingleWordAudio(1, 'ex-1', 'tasks')`, ctx);
  assert.equal(telemetry.ttsSpeakCalls, 0, 'playSingleWordAudio must NEVER fall back to TTS');
  console.log('  PASS  Android Word Trainer: saves real voice URL and never fakes "Mi voz" with TTS');
}

// Test 9: Desktop resilience against stale sf_no_parallel_rec + togglePlayUserAudio never fakes voice with TTS
{
  const { ctx, telemetry } = createMockRuntime({
    ua: DESKTOP_UA,
    srMode: 'normal',
    initialStorage: { sf_no_parallel_rec: '1' },
  });
  assert.equal(vm.runInContext('MicPolicy.allowParallelRecorder()', ctx), true, 'Stale sf_no_parallel_rec must not permanently disable desktop MediaRecorder');

  vm.runInContext(`
    state.lastUserAudioUrl = null;
    state.lastEvaluation = { evaluation: { transcript: 'hello world' } };
    togglePlayUserAudio();
  `, ctx);
  assert.equal(telemetry.ttsSpeakCalls, 0, 'togglePlayUserAudio must NEVER fall back to TTS when recording is absent');
  console.log('  PASS  Desktop resilience: stale compat flag does not kill MediaRecorder & zero TTS fallback');
}

console.log('\nAll 9 runtime tests PASSED.');
process.exit(0);
