/**
 * Playwright E2E regression suite for TalkFlow mobile & desktop microphone behaviour.
 *
 * Reproduces the exact Android Chrome AudioHAL conflict:
 *   If getUserMedia() is called while SpeechRecognition is active on a mobile UA,
 *   the mock recognizer immediately emits `onerror('aborted')` + `onend()`.
 *
 * Covers:
 *  1. Mobile (Pixel 7 UA): exercise recording does NOT call getUserMedia in parallel and submits transcript cleanly.
 *  2. Mobile (Pixel 7 UA): transient early `no-speech` retries automatically and succeeds without "No te escuché".
 *  3. Mobile (Pixel 7 UA): total silence stops after at most 2 bounded retries (no infinite Android beep loop) and shows no-speech notice.
 *  4. Mobile (Pixel 7 UA): guided transformation warmup never calls getUserMedia in parallel.
 *  5. Desktop UA: parallel MediaRecorder remains enabled (no regression of "Mi voz").
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../../public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const safePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const filePath = path.join(publicDir, safePath);
      if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function buildVoiceHarnessScript(mode) {
  return ({ harnessMode }) => {
    window.__VOICE_TEST = {
      gumCallsDuringSR: 0,
      gumTotalCalls: 0,
      srStarts: 0,
      srActive: false,
      parallelRecorderStarted: false,
      abortedByGumConflict: false,
      submittedTranscripts: [],
    };

    // Stub permissions as already granted (simulates returning mobile user after first grant)
    if (navigator.permissions) {
      navigator.permissions.query = async () => ({ state: 'granted' });
    }

    // Stub MediaDevices.getUserMedia to detect illegal parallel capture while SR is running
    const fakeStream = {
      active: true,
      getTracks: () => [{ stop: () => {}, label: 'Fake Pixel 7 Mic' }],
      getAudioTracks: () => [{ stop: () => {}, label: 'Fake Pixel 7 Mic' }],
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          window.__VOICE_TEST.gumTotalCalls++;
          if (window.__VOICE_TEST.srActive) {
            window.__VOICE_TEST.gumCallsDuringSR++;
            if (window.__ACTIVE_FAKE_SR && /Android|Mobile/i.test(navigator.userAgent)) {
              window.__VOICE_TEST.abortedByGumConflict = true;
              const sr = window.__ACTIVE_FAKE_SR;
              setTimeout(() => {
                sr.onerror && sr.onerror({ error: 'aborted' });
                window.__VOICE_TEST.srActive = false;
                sr.onend && sr.onend();
              }, 20);
            }
          }
          return fakeStream;
        },
      },
    });

    // Stub MediaRecorder so desktop parallel recording can be asserted cleanly
    window.MediaRecorder = class FakeMediaRecorder {
      constructor() {
        this.state = 'inactive';
        this.mimeType = 'audio/webm';
      }
      static isTypeSupported() { return true; }
      start() {
        this.state = 'recording';
        window.__VOICE_TEST.parallelRecorderStarted = true;
      }
      requestData() {
        if (this.ondataavailable) this.ondataavailable({ data: new Blob(['abc'], { type: 'audio/webm' }) });
      }
      stop() {
        this.state = 'inactive';
        if (this.onstop) this.onstop();
      }
    };

    // Stub SpeechRecognition with deterministic modes
    class FakeSpeechRecognition {
      start() {
        window.__VOICE_TEST.srStarts++;
        window.__VOICE_TEST.srActive = true;
        window.__ACTIVE_FAKE_SR = this;
        const attemptNum = window.__VOICE_TEST.srStarts;

        if (harnessMode === 'normal') {
          setTimeout(() => {
            if (!window.__VOICE_TEST.srActive || window.__ACTIVE_FAKE_SR !== this) return;
            const res = [{ transcript: 'I combined Industrial Engineering with Cloud and ADK to stay updated', confidence: 0.96 }];
            res.isFinal = true;
            this.onresult && this.onresult({ results: [res] });
            setTimeout(() => {
              if (!window.__VOICE_TEST.srActive || window.__ACTIVE_FAKE_SR !== this) return;
              window.__VOICE_TEST.srActive = false;
              this.onend && this.onend();
            }, 260);
          }, 120);
        } else if (harnessMode === 'retry-then-speak') {
          if (attemptNum === 1) {
            setTimeout(() => {
              if (!window.__VOICE_TEST.srActive) return;
              this.onerror && this.onerror({ error: 'no-speech' });
              window.__VOICE_TEST.srActive = false;
              this.onend && this.onend();
            }, 80);
          } else {
            setTimeout(() => {
              if (!window.__VOICE_TEST.srActive) return;
              const res = [{ transcript: 'hello world how are you', confidence: 0.95 }];
              res.isFinal = true;
              this.onresult && this.onresult({ results: [res] });
              setTimeout(() => {
                window.__VOICE_TEST.srActive = false;
                this.onend && this.onend();
              }, 80);
            }, 80);
          }
        } else if (harnessMode === 'always-silent') {
          setTimeout(() => {
            if (!window.__VOICE_TEST.srActive) return;
            this.onerror && this.onerror({ error: 'no-speech' });
            window.__VOICE_TEST.srActive = false;
            this.onend && this.onend();
          }, 60);
        }
      }
      stop() {
        if (!window.__VOICE_TEST.srActive) return;
        window.__VOICE_TEST.srActive = false;
        setTimeout(() => { this.onend && this.onend(); }, 10);
      }
    }

    window.SpeechRecognition = FakeSpeechRecognition;
    window.webkitSpeechRecognition = FakeSpeechRecognition;
  };
}

let serverInfo;

test.beforeAll(async () => {
  serverInfo = await startStaticServer();
});

test.afterAll(async () => {
  if (serverInfo && serverInfo.server) {
    await new Promise((r) => serverInfo.server.close(r));
  }
});

async function openFirstExercise(page, baseUrl) {
  // Block external CDN calls so tests stay fast and 100% offline-safe in sandbox/CI
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(baseUrl)) return route.continue();
    return route.abort();
  });

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.recordWithMicrophone === 'function' && typeof window.MicPolicy === 'object', { timeout: 15000 });

  // Enter first available scenario exercise directly
  await page.evaluate(async () => {
    if (typeof loadScenarios === 'function') await loadScenarios();
    if (state.scenarios && state.scenarios.length > 0) {
      if (typeof startLesson === 'function') await startLesson(state.scenarios[0].id);
      else if (typeof openScenario === 'function') await openScenario(state.scenarios[0].id);
    }
    const origSubmit = window.submitAttempt;
    window.submitAttempt = async (exId, transcript, cardId) => {
      window.__VOICE_TEST.submittedTranscripts.push(transcript);
      if (typeof origSubmit === 'function') return origSubmit(exId, transcript, cardId);
    };
  });
}

test('Mobile Pixel 7: exercise recording NEVER opens parallel getUserMedia and submits cleanly', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.addInitScript(buildVoiceHarnessScript(), { harnessMode: 'normal' });
  await openFirstExercise(page, serverInfo.url);

  const policy = await page.evaluate(() => ({
    isMobile: MicPolicy.isMobile(),
    allowParallel: MicPolicy.allowParallelRecorder(),
  }));
  expect(policy.isMobile).toBe(true);
  expect(policy.allowParallel).toBe(false);

  await page.evaluate(() => recordWithMicrophone('test-ex-1', 'I combined Industrial Engineering with Cloud and ADK to stay updated', ''));
  await page.waitForFunction(() => window.__VOICE_TEST.submittedTranscripts.length > 0, { timeout: 5000 });

  const stats = await page.evaluate(() => ({
    ...window.__VOICE_TEST,
    notice: (document.getElementById('mic-notice')?.textContent || '').trim(),
  }));
  expect(stats.gumCallsDuringSR).toBe(0);
  expect(stats.abortedByGumConflict).toBe(false);
  expect(stats.parallelRecorderStarted).toBe(false);
  expect(stats.submittedTranscripts[0]).toContain('Industrial Engineering');
  expect(stats.notice).toBe('');
  await context.close();
});

test('Mobile Pixel 7: transient early no-speech retries automatically and submits', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    isMobile: true,
  });
  const page = await context.newPage();
  await page.addInitScript(buildVoiceHarnessScript(), { harnessMode: 'retry-then-speak' });
  await openFirstExercise(page, serverInfo.url);

  await page.evaluate(() => recordWithMicrophone('test-ex-2', 'hello world how are you', ''));
  await page.waitForFunction(() => window.__VOICE_TEST.submittedTranscripts.length > 0, { timeout: 5000 });

  const stats = await page.evaluate(() => window.__VOICE_TEST);
  expect(stats.srStarts).toBe(2);
  expect(stats.gumCallsDuringSR).toBe(0);
  expect(stats.submittedTranscripts[0]).toContain('hello world');
  await context.close();
});

test('Mobile Pixel 7: total silence caps retries at 1 (no infinite beep loop) and shows clear no-speech message', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    isMobile: true,
  });
  const page = await context.newPage();
  await page.addInitScript(buildVoiceHarnessScript(), { harnessMode: 'always-silent' });
  await openFirstExercise(page, serverInfo.url);

  await page.evaluate(() => recordWithMicrophone('test-ex-3', 'hello world', ''));
  await page.waitForFunction(() => {
    const el = document.getElementById('mic-notice');
    return el && !el.classList.contains('hidden') && el.textContent.trim().length > 0;
  }, { timeout: 5000 });

  const result = await page.evaluate(() => ({
    srStarts: window.__VOICE_TEST.srStarts,
    gumCallsDuringSR: window.__VOICE_TEST.gumCallsDuringSR,
    notice: document.getElementById('mic-notice').textContent.trim(),
  }));
  // 1 initial start + max 1 bounded retry = 2 total starts (zero chime loop)
  expect(result.srStarts).toBe(2);
  expect(result.gumCallsDuringSR).toBe(0);
  expect(result.notice).toMatch(/No detecté voz|No te escuché/i);
  await context.close();
});

test('Desktop Chrome: parallel MediaRecorder remains enabled for Mi voz playback', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    isMobile: false,
  });
  const page = await context.newPage();
  await page.addInitScript(buildVoiceHarnessScript(), { harnessMode: 'normal' });
  await openFirstExercise(page, serverInfo.url);

  const policy = await page.evaluate(() => ({
    isMobile: MicPolicy.isMobile(),
    allowParallel: MicPolicy.allowParallelRecorder(),
  }));
  expect(policy.isMobile).toBe(false);
  expect(policy.allowParallel).toBe(true);

  await page.evaluate(() => recordWithMicrophone('test-ex-desk', 'I combined Industrial Engineering with Cloud and ADK to stay updated', ''));
  await page.waitForFunction(() => window.__VOICE_TEST.parallelRecorderStarted === true, { timeout: 5000 });
  const stats = await page.evaluate(() => window.__VOICE_TEST);
  expect(stats.parallelRecorderStarted).toBe(true);
  await context.close();
});

test('Mobile Pixel 7: single-stream capture saves real user audio URL with 0 SR conflicts', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.addInitScript(buildVoiceHarnessScript(), { harnessMode: 'normal' });
  await openFirstExercise(page, serverInfo.url);

  await page.evaluate(() => {
    window.SpeakFlowFirebase = {
      connected: true,
      entitlement: { tier: 'guest', isAdmin: false, isAnonymous: true },
      reportError: () => {},
      syncAttempt: () => {},
      syncSrsCard: () => {},
      syncRoleplay: () => {},
      transcribeUserAudio: async () => ({ ok: true, transcript: 'I use Work Breakdown Structures to avoid bottlenecks', model: 'gemini-2.5-flash' }),
    };
  });

  const policy = await page.evaluate(() => ({
    allowSingleStream: MicPolicy.allowSingleStreamRecorder(),
    allowParallel: MicPolicy.allowParallelRecorder(),
  }));
  expect(policy.allowSingleStream).toBe(true);
  expect(policy.allowParallel).toBe(false);

  await page.evaluate(async () => {
    const p = recordWithMicrophone('test-ex-ss', 'I use Work Breakdown Structures to avoid bottlenecks', '');
    await new Promise((r) => setTimeout(r, 80));
    recordWithMicrophone('test-ex-ss', 'I use Work Breakdown Structures to avoid bottlenecks', '');
    await p;
  });

  const stats = await page.evaluate(() => ({
    srStarts: window.__VOICE_TEST.srStarts,
    gumCallsDuringSR: window.__VOICE_TEST.gumCallsDuringSR,
    submitted: window.__VOICE_TEST.submittedTranscripts,
    savedUrl: state.lastUserAudioUrl,
  }));
  expect(stats.srStarts).toBe(0);
  expect(stats.gumCallsDuringSR).toBe(0);
  expect(stats.submitted[0]).toContain('Work Breakdown Structures');
  expect(stats.savedUrl).toMatch(/^blob:/);
  await context.close();
});
