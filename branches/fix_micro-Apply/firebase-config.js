/**
 * Firebase Web SDK Connector for TalkFlow / SpeakFlow
 * Project ID: shadowing-efcab | App: shadowing
 *
 * Single source of truth for:
 *  - Firebase Auth (Anonymous onboarding + Google Sign-In with lossless account linking)
 *  - Firestore (strictly aligned with hardened firestore.rules)
 *  - Entitlements & daily AI usage quota (read-only entitlements/{uid} + monotonic usage/{dayId})
 *  - Optional Firebase App Check (reCAPTCHA v3) & Sentry browser error reporting (no PII/audio)
 */

import { initializeApp, getApps, deleteApp } from "firebase/app";
import { getAnalytics, isSupported as isAnalyticsSupported } from "firebase/analytics";
import {
  getAuth,
  onAuthStateChanged,
  signInAnonymously,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  linkWithPopup,
  linkWithRedirect,
  signOut,
} from "firebase/auth";
import {
  initializeFirestore,
  getFirestore,
  enableNetwork,
  doc,
  setDoc,
  getDoc,
  updateDoc,
} from "firebase/firestore";
import { getAI, GoogleAIBackend, getGenerativeModel } from "firebase/ai";

export const DEFAULT_PROJECT_CONFIG = {
  apiKey: "AIzaSyCzMgjgyy3m9PZVCYoUgPYERActP9Wpji8",
  authDomain: "shadowing-efcab.firebaseapp.com",
  projectId: "shadowing-efcab",
  storageBucket: "shadowing-efcab.firebasestorage.app",
  messagingSenderId: "679028690937",
  appId: "1:679028690937:web:97def90cf97255ed2af728",
  measurementId: "G-KK84CSKQCP",
};

/**
 * Optional public client keys (safe to live in frontend bundle):
 * - Set SENTRY_DSN once you create your Sentry browser project.
 * - Set APP_CHECK_SITE_KEY once you enable reCAPTCHA v3 in Firebase App Check.
 */
export const RUNTIME_SECURITY_CONFIG = {
  sentryDsn: (typeof window !== "undefined" && window.TALKFLOW_SENTRY_DSN) || "",
  appCheckSiteKey: (typeof window !== "undefined" && window.TALKFLOW_APP_CHECK_SITE_KEY) || "",
  appBuild: (typeof window !== "undefined" && window.TALKFLOW_APP_BUILD) || "2026.12.10-mic2",
};

export const TIER_DEFAULT_LIMITS = {
  guest: 2,
  free: 3,
  beta_tester: 20,
  pro: 40,
  admin: 200,
};

function clampStr(val, maxLen) {
  if (val === null || val === undefined) return "";
  return String(val).slice(0, maxLen);
}

function clampNum(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function todayKeyUtc() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

export function parseFirebaseConfigInput(rawInput) {
  if (!rawInput) return null;
  if (typeof rawInput === "object") return { ...DEFAULT_PROJECT_CONFIG, ...rawInput };
  const text = String(rawInput).trim();
  if (!text) return null;

  if (/^AIza[0-9A-Za-z_-]{25,}$/.test(text)) {
    return { ...DEFAULT_PROJECT_CONFIG, apiKey: text };
  }

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      return { ...DEFAULT_PROJECT_CONFIG, ...parsed };
    }
  } catch (_) {}

  const extracted = { ...DEFAULT_PROJECT_CONFIG };
  const keys = ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId", "measurementId"];
  let foundAny = false;
  for (const k of keys) {
    const re = new RegExp(`["']?${k}["']?\\s*:\\s*(?:[^"'\\n,}]*?\\|\\|\\s*)?["']([^"']+)["']`);
    const m = text.match(re);
    if (m && m[1]) {
      extracted[k] = m[1].trim();
      foundAny = true;
    }
  }
  return foundAny ? extracted : null;
}

export async function initializeShadowingFirebaseApp(firebaseConfig) {
  const cfg = parseFirebaseConfigInput(firebaseConfig) || DEFAULT_PROJECT_CONFIG;
  if (getApps().length) {
    for (const existing of getApps()) {
      await deleteApp(existing);
    }
  }
  const app = initializeApp(cfg);
  let analytics = null;
  if (typeof window !== "undefined") {
    try {
      if (await isAnalyticsSupported()) {
        analytics = getAnalytics(app);
      }
    } catch (_) {}
  }
  return { app, analytics, config: cfg };
}

function initSentryIfConfigured() {
  if (typeof window === "undefined") return;
  const dsn = RUNTIME_SECURITY_CONFIG.sentryDsn || localStorage.getItem("sf_sentry_dsn") || "";
  if (!dsn || !window.Sentry || window._talkflowSentryReady) return;
  try {
    window.Sentry.init({
      dsn,
      release: `talkflow@${RUNTIME_SECURITY_CONFIG.appBuild}`,
      environment: ["localhost", "127.0.0.1"].includes(location.hostname) ? "development" : "production",
      tracesSampleRate: 0.1,
      sendDefaultPii: false,
      beforeSend(event) {
        // Strip any accidental user email/transcript payloads
        if (event.user) delete event.user.email;
        return event;
      },
    });
    window._talkflowSentryReady = true;
  } catch (_) {}
}

export class SpeakFlowFirebaseBridge {
  constructor() {
    this.app = null;
    this.analytics = null;
    this.auth = null;
    this.db = null;
    this.user = null;
    this.connected = false;
    this.onlineEnabled = false;
    this.entitlement = {
      tier: "guest",
      role: "learner",
      isAdmin: false,
      isAnonymous: true,
      dailyRoleplayLimit: TIER_DEFAULT_LIMITS.guest,
      dailyRoleplayUsed: 0,
      email: "",
      displayName: "",
      photoURL: "",
      uid: "",
    };
    const hasStorage = typeof localStorage !== "undefined";
    this.localUid =
      (hasStorage && localStorage.getItem("sf_anon_uid")) || `anon-${Math.random().toString(36).slice(2, 10)}`;
    if (hasStorage) {
      localStorage.setItem("sf_anon_uid", this.localUid);
    }
  }

  reportError(error, context = {}) {
    try {
      if (typeof window !== "undefined" && window.Sentry && window._talkflowSentryReady) {
        window.Sentry.withScope((scope) => {
          scope.setTag("app_build", RUNTIME_SECURITY_CONFIG.appBuild);
          scope.setTag("tier", this.entitlement.tier || "guest");
          Object.entries(context || {}).forEach(([k, v]) => scope.setExtra(k, v));
          if (error instanceof Error) {
            window.Sentry.captureException(error);
          } else {
            window.Sentry.captureMessage(String(error), "warning");
          }
        });
      }
    } catch (_) {}
  }

  getStoredConfig() {
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem("sf_firebase_config");
        if (raw) {
          const cfg = parseFirebaseConfigInput(raw);
          if (cfg && cfg.apiKey) return cfg;
        }
      }
    } catch (_) {}
    if (typeof window !== "undefined" && window.FIREBASE_CONFIG) return window.FIREBASE_CONFIG;
    return DEFAULT_PROJECT_CONFIG;
  }

  async saveFirebaseConfig(rawInput) {
    const parsed = parseFirebaseConfigInput(rawInput);
    if (!parsed || !parsed.apiKey) {
      return {
        connected: false,
        reason:
          "Pega el bloque npm 'const firebaseConfig = { ... };' de shadowing-efcab o tu apiKey (AIza...).",
      };
    }
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("sf_firebase_config", JSON.stringify(parsed));
    }
    return await this.init(parsed);
  }

  async _initAppCheckIfConfigured() {
    const siteKey =
      RUNTIME_SECURITY_CONFIG.appCheckSiteKey ||
      (typeof localStorage !== "undefined" ? localStorage.getItem("sf_app_check_key") || "" : "");
    if (!siteKey || !this.app) return;
    try {
      const mod = await import("firebase/app-check");
      if (mod && mod.initializeAppCheck && mod.ReCaptchaV3Provider) {
        mod.initializeAppCheck(this.app, {
          provider: new mod.ReCaptchaV3Provider(siteKey),
          isTokenAutoRefreshEnabled: true,
        });
      }
    } catch (err) {
      console.warn("[TalkFlow AppCheck] Optional init skipped:", err?.message || err);
    }
  }

  _emitReady(mode, extra = {}) {
    if (typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent("speakflow:firebase-ready", {
        detail: {
          mode,
          uid: this.user ? this.user.uid : this.localUid,
          projectId: (this.app && this.app.options && this.app.options.projectId) || DEFAULT_PROJECT_CONFIG.projectId,
          entitlement: { ...this.entitlement },
          ...extra,
        },
      })
    );
  }

  async _syncUserProfileDoc() {
    if (!this.db || !this.user) return;
    const validCefr = ["ALL", "A1", "A2", "B1", "B2", "C1", "C2"];
    const storedCefr =
      typeof localStorage !== "undefined" ? localStorage.getItem("sf_cefr") || "A1" : "A1";
    const safeCefr = validCefr.includes(storedCefr) ? storedCefr : "A1";
    const profilePayload = {
      uid: this.user.uid,
      isAnonymous: !!this.user.isAnonymous,
      displayName: clampStr(this.user.displayName || (this.user.isAnonymous ? "Invitado" : "Estudiante"), 80),
      nativeLang: "es",
      speechLang: clampStr((typeof localStorage !== "undefined" && localStorage.getItem("sf_speech_lang")) || "en-US", 16),
      cefrLevel: safeCefr,
      projectId: clampStr((this.app && this.app.options && this.app.options.projectId) || "shadowing-efcab", 64),
      appName: "talkflow",
      sdkMode: "firebase-modular-v11",
      onlineAccess: true,
      updatedAt: new Date().toISOString(),
    };
    try {
      await setDoc(doc(this.db, "users", this.user.uid), profilePayload, { merge: true });
    } catch (err) {
      console.warn("[TalkFlow] Profile sync warning:", err?.code || err?.message || err);
    }
  }

  async refreshEntitlement() {
    if (!this.user) {
      this.entitlement = {
        tier: "guest",
        role: "learner",
        isAdmin: false,
        isAnonymous: true,
        dailyRoleplayLimit: TIER_DEFAULT_LIMITS.guest,
        dailyRoleplayUsed: 0,
        email: "",
        displayName: "Invitado",
        photoURL: "",
        uid: this.localUid,
      };
      return this.entitlement;
    }

    let isAdmin = false;
    try {
      const tokenResult = await this.user.getIdTokenResult();
      isAdmin = !!(tokenResult && tokenResult.claims && tokenResult.claims.admin === true);
    } catch (_) {}

    let tier = this.user.isAnonymous ? "guest" : "free";
    let role = isAdmin ? "admin" : "learner";
    let customLimit = null;

    if (this.db) {
      try {
        const snap = await getDoc(doc(this.db, "entitlements", this.user.uid));
        if (snap.exists()) {
          const data = snap.data() || {};
          const validUntilMs = data.validUntil && typeof data.validUntil.toMillis === "function"
            ? data.validUntil.toMillis()
            : (typeof data.validUntil === "string" ? Date.parse(data.validUntil) : null);
          const notExpired = !validUntilMs || validUntilMs > Date.now();
          if (notExpired && ["free", "beta_tester", "pro", "admin"].includes(data.tier)) {
            tier = data.tier;
          }
          if (data.role === "admin" && isAdmin) {
            role = "admin";
          }
          if (typeof data.dailyRoleplayLimit === "number" && data.dailyRoleplayLimit > 0) {
            customLimit = data.dailyRoleplayLimit;
          }
        }
      } catch (_) {}
    }

    if (isAdmin) {
      tier = "admin";
      role = "admin";
    }

    const usedToday = await this.getDailyUsage();
    this.entitlement = {
      tier,
      role,
      isAdmin,
      isAnonymous: !!this.user.isAnonymous,
      dailyRoleplayLimit: customLimit || TIER_DEFAULT_LIMITS[tier] || TIER_DEFAULT_LIMITS.free,
      dailyRoleplayUsed: usedToday,
      email: this.user.email || "",
      displayName: this.user.displayName || (this.user.isAnonymous ? "Invitado" : (this.user.email || "Estudiante")),
      photoURL: this.user.photoURL || "",
      uid: this.user.uid,
    };

    this._emitReady("firebase-live", { onlineEnabled: this.onlineEnabled });
    return this.entitlement;
  }

  async getDailyUsage() {
    const day = todayKeyUtc();
    if (!this.db || !this.user) {
      try {
        const raw = localStorage.getItem(`sf_usage_${day}`);
        return raw ? parseInt(raw, 10) || 0 : 0;
      } catch (_) {
        return 0;
      }
    }
    try {
      const snap = await getDoc(doc(this.db, "users", this.user.uid, "usage", day));
      if (snap.exists()) {
        const count = Number(snap.data().roleplayCount) || 0;
        this.entitlement.dailyRoleplayUsed = count;
        return count;
      }
    } catch (_) {}
    return 0;
  }

  async checkAndConsumeRoleplayQuota() {
    const day = todayKeyUtc();
    const limit = this.entitlement.dailyRoleplayLimit || TIER_DEFAULT_LIMITS.free;
    const current = await this.getDailyUsage();
    if (!this.entitlement.isAdmin && current >= limit) {
      return { allowed: false, used: current, limit, tier: this.entitlement.tier };
    }

    const nextCount = current + 1;
    if (this.db && this.user) {
      const ref = doc(this.db, "users", this.user.uid, "usage", day);
      try {
        if (current === 0) {
          await setDoc(ref, { day, roleplayCount: 1, updatedAt: new Date().toISOString() });
        } else {
          await updateDoc(ref, { roleplayCount: nextCount, updatedAt: new Date().toISOString() });
        }
      } catch (err) {
        console.warn("[TalkFlow] Usage quota update warning:", err?.code || err?.message || err);
      }
    } else {
      try { localStorage.setItem(`sf_usage_${day}`, String(nextCount)); } catch (_) {}
    }

    this.entitlement.dailyRoleplayUsed = nextCount;
    this._emitReady(this.connected ? "firebase-live" : "local-fallback");
    return { allowed: true, used: nextCount, limit, tier: this.entitlement.tier };
  }

  async init(customConfig = null) {
    initSentryIfConfigured();
    const cfg = customConfig || this.getStoredConfig();
    if (!cfg || !cfg.apiKey || String(cfg.apiKey).startsWith("REPLACE_")) {
      this.connected = false;
      this._emitReady("local-fallback", { reason: "no_api_key" });
      return { connected: false, uid: this.localUid, reason: "no_api_key" };
    }
    try {
      if (getApps().length && customConfig) {
        for (const existing of getApps()) await deleteApp(existing);
      }
      this.app = getApps().length ? getApps()[0] : initializeApp(cfg);
      try {
        if (typeof window !== "undefined" && (await isAnalyticsSupported())) {
          this.analytics = getAnalytics(this.app);
        }
      } catch (_) {}

      await this._initAppCheckIfConfigured();

      this.auth = getAuth(this.app);
      try {
        this.db = initializeFirestore(this.app, { experimentalAutoDetectLongPolling: true });
      } catch (_) {
        this.db = getFirestore(this.app);
      }
      this._firestoreFns = { doc, setDoc, getDoc, updateDoc, enableNetwork };

      await enableNetwork(this.db);
      this.onlineEnabled = true;

      // Handle any pending redirect sign-in result (mobile/TWA fallback)
      try {
        await getRedirectResult(this.auth);
      } catch (redirErr) {
        if (redirErr && redirErr.code !== "auth/credential-already-in-use") {
          console.warn("[TalkFlow Auth] Redirect result warning:", redirErr.code || redirErr.message);
        }
      }

      // Wait for existing persisted auth session before creating a new anonymous account
      const existingUser = await new Promise((resolve) => {
        const unsub = onAuthStateChanged(this.auth, (u) => {
          unsub();
          resolve(u);
        });
      });

      if (existingUser) {
        this.user = existingUser;
      } else {
        const cred = await signInAnonymously(this.auth);
        this.user = cred.user;
      }
      this.connected = true;

      // Keep reacting to future auth changes
      if (!this._authUnsub) {
        this._authUnsub = onAuthStateChanged(this.auth, async (u) => {
          if (u && (!this.user || u.uid !== this.user.uid || u.isAnonymous !== this.user.isAnonymous)) {
            this.user = u;
            await this._syncUserProfileDoc();
            await this.refreshEntitlement();
          }
        });
      }

      await this._syncUserProfileDoc();
      await this.refreshEntitlement();

      return {
        connected: true,
        uid: this.user.uid,
        projectId: cfg.projectId || DEFAULT_PROJECT_CONFIG.projectId,
        onlineEnabled: true,
        entitlement: { ...this.entitlement },
      };
    } catch (err) {
      this.connected = false;
      const errMsg = String(err && err.message ? err.message : err);
      this.reportError(err, { phase: "firebase_init" });
      this._emitReady("local-fallback", { error: errMsg });
      return { connected: false, uid: this.localUid, reason: errMsg };
    }
  }

  async signInWithGoogle() {
    if (!this.auth) {
      const res = await this.init();
      if (!res.connected || !this.auth) {
        return { ok: false, error: res.reason || "Firebase Auth no inicializado" };
      }
    }
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });

    try {
      let cred;
      if (this.auth.currentUser && this.auth.currentUser.isAnonymous) {
        try {
          cred = await linkWithPopup(this.auth.currentUser, provider);
        } catch (linkErr) {
          if (linkErr && linkErr.code === "auth/credential-already-in-use") {
            cred = await signInWithPopup(this.auth, provider);
          } else if (linkErr && (linkErr.code === "auth/popup-blocked" || linkErr.code === "auth/operation-not-supported-in-this-environment")) {
            await linkWithRedirect(this.auth.currentUser, provider);
            return { ok: true, redirecting: true };
          } else {
            throw linkErr;
          }
        }
      } else {
        try {
          cred = await signInWithPopup(this.auth, provider);
        } catch (popErr) {
          if (popErr && (popErr.code === "auth/popup-blocked" || popErr.code === "auth/operation-not-supported-in-this-environment")) {
            await signInWithRedirect(this.auth, provider);
            return { ok: true, redirecting: true };
          }
          throw popErr;
        }
      }
      if (cred && cred.user) {
        this.user = cred.user;
        await this._syncUserProfileDoc();
        await this.refreshEntitlement();
      }
      return { ok: true, entitlement: { ...this.entitlement } };
    } catch (err) {
      const code = err && err.code ? err.code : "auth/unknown";
      if (code !== "auth/popup-closed-by-user" && code !== "auth/cancelled-popup-request") {
        this.reportError(err, { phase: "google_sign_in", code });
      }
      return { ok: false, code, error: err && err.message ? err.message : String(err) };
    }
  }

  async signOutUser() {
    if (!this.auth) return { ok: false };
    try {
      await signOut(this.auth);
      const cred = await signInAnonymously(this.auth);
      this.user = cred.user;
      await this._syncUserProfileDoc();
      await this.refreshEntitlement();
      return { ok: true, entitlement: { ...this.entitlement } };
    } catch (err) {
      this.reportError(err, { phase: "sign_out" });
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async enableOnlineFirestore() {
    if (this.db && this._firestoreFns && this._firestoreFns.enableNetwork) {
      await this._firestoreFns.enableNetwork(this.db);
      this.onlineEnabled = true;
      return { onlineEnabled: true, connected: this.connected, uid: this.user ? this.user.uid : this.localUid };
    }
    return await this.init();
  }

  async syncAttempt(attemptData = {}) {
    if (!this.connected || !this.db || !this.user) return;
    try {
      const attemptId = clampStr(attemptData.id || `att_${Date.now()}`, 64);
      const rawScore = Number(attemptData.score ?? 0);
      const pctScore = rawScore > 0 && rawScore <= 1 ? Math.round(rawScore * 100) : clampNum(rawScore, 0, 100, 0);
      const payload = {
        id: attemptId,
        scenarioId: clampStr(attemptData.scenarioId || attemptData.scenario_id || "", 120),
        phraseId: clampStr(attemptData.phraseId || attemptData.phrase_id || attemptData.exercise_id || "", 120),
        stageType: clampStr(attemptData.stageType || "exercise", 32),
        stageLabel: clampStr(attemptData.stageLabel || "", 64),
        score: pctScore,
        passed: !!attemptData.passed,
        transcript: clampStr(attemptData.transcript || "", 1000),
        expected: clampStr(attemptData.expected || "", 1000),
        errors: Array.isArray(attemptData.errors) ? attemptData.errors.slice(0, 50) : [],
        feedback: clampStr(attemptData.feedback || "", 1000),
        timestamp: clampNum(attemptData.timestamp || Date.now(), 0, 9999999999999, Date.now()),
        createdAt: new Date().toISOString(),
      };
      await setDoc(doc(this.db, "users", this.user.uid, "attempts", attemptId), payload);
    } catch (err) {
      console.warn("[TalkFlow] syncAttempt skipped:", err?.code || err?.message);
    }
  }

  async syncSrsCard(cardData = {}) {
    if (!this.connected || !this.db || !this.user) return;
    try {
      const cardId = clampStr(
        cardData.card_id || `${cardData.scenario_id || "sc"}_${cardData.phrase_id || Date.now()}`,
        120
      );
      const payload = {
        card_id: cardId,
        scenario_id: clampStr(cardData.scenario_id || "local", 120),
        phrase_id: clampStr(cardData.phrase_id || cardId, 120),
        kind: clampStr(cardData.kind || "phrase", 24),
        focus_words: Array.isArray(cardData.focus_words)
          ? cardData.focus_words.slice(0, 20).map((w) => clampStr(w, 60))
          : [],
        ease: clampNum(cardData.ease ?? 2.5, 1.0, 5.0, 2.5),
        interval_days: clampNum(cardData.interval_days ?? 0, 0, 3650, 0),
        repetitions: Math.trunc(clampNum(cardData.repetitions ?? 0, 0, 10000, 0)),
        lapses: Math.trunc(clampNum(cardData.lapses ?? 0, 0, 10000, 0)),
        last_score: clampNum(cardData.last_score ?? 0, 0, 100, 0),
        due_at: clampStr(cardData.due_at || new Date().toISOString(), 40),
        updatedAt: new Date().toISOString(),
      };
      await setDoc(doc(this.db, "users", this.user.uid, "srs_cards", cardId), payload, { merge: true });
    } catch (err) {
      console.warn("[TalkFlow] syncSrsCard skipped:", err?.code || err?.message);
    }
  }

  async syncRoleplay(roleplayData = {}) {
    if (!this.connected || !this.db || !this.user) return;
    try {
      const sessionId = clampStr(roleplayData.session_id || `rp_${Date.now()}`, 80);
      const rawScore = Number(roleplayData.score ?? roleplayData.average_score ?? 0);
      const pctScore = rawScore > 0 && rawScore <= 1 ? Math.round(rawScore * 100) : clampNum(rawScore, 0, 100, 0);
      const payload = {
        session_id: sessionId,
        scenario_id: clampStr(roleplayData.scenario_id || "unknown", 120),
        stage: clampStr(roleplayData.stage || roleplayData.status || "active", 32),
        turn_count: Math.trunc(clampNum(roleplayData.turn_count ?? 1, 0, 200, 1)),
        completed: roleplayData.completed === true || roleplayData.status === "completed",
        score: pctScore,
        summary: clampStr(roleplayData.summary || "", 2000),
        updatedAt: new Date().toISOString(),
      };
      await setDoc(doc(this.db, "users", this.user.uid, "roleplay_sessions", sessionId), payload, { merge: true });
    } catch (err) {
      console.warn("[TalkFlow] syncRoleplay skipped:", err?.code || err?.message);
    }
  }

  async loadAdminContent(docId = "cv") {
    if (!this.connected || !this.db || !this.entitlement.isAdmin) return null;
    try {
      const snap = await getDoc(doc(this.db, "admin_content", docId));
      return snap.exists() ? snap.data() : null;
    } catch (_) {
      return null;
    }
  }

  async askJsonLlm(systemPrompt, recentHistory, userMessage, { consumeQuota = false } = {}) {
    // Require an authenticated Firebase user (Anonymous or Google) before calling Firebase AI Logic
    if (!this.connected || !this.user || !this.app) return null;

    if (consumeQuota) {
      const quota = await this.checkAndConsumeRoleplayQuota();
      if (!quota.allowed) {
        return {
          _quotaExceeded: true,
          used: quota.used,
          limit: quota.limit,
          tier: quota.tier,
        };
      }
    }

    const contents = [
      ...(recentHistory || []).map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: clampStr(m.content, 2000) }],
      })),
      { role: "user", parts: [{ text: clampStr(userMessage, 2000) }] },
    ];

    for (const modelName of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      try {
        const ai = getAI(this.app, { backend: new GoogleAIBackend() });
        const model = getGenerativeModel(ai, {
          model: modelName,
          systemInstruction: systemPrompt,
          generationConfig: { responseMimeType: "application/json", temperature: 0.65 },
        });
        const res = await model.generateContent({ contents });
        const raw = res?.response?.text ? res.response.text() : "";
        if (raw) {
          const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
          const parsed = JSON.parse(cleaned);
          if (parsed && typeof parsed === "object") return parsed;
        }
      } catch (err) {
        console.debug(`[TalkFlow AI] ${modelName} fallback:`, err?.message || err);
      }
    }
    return null;
  }

  async askRoleplayLlm(systemPrompt, recentHistory, userMessage) {
    const parsed = await this.askJsonLlm(systemPrompt, recentHistory, userMessage);
    if (parsed && parsed._quotaExceeded) return parsed;
    return parsed && parsed.reply ? parsed : null;
  }

  async transcribeUserAudio(audioBase64, mimeType = "audio/webm", { lang = "en-US", singleWord = false } = {}) {
    if (!this.connected || !this.user || !this.app || !audioBase64) return null;
    // Gemini expects base audio MIME without ;codecs=... suffix
    const cleanMime = String(mimeType || "audio/webm").split(";")[0].trim().toLowerCase() || "audio/webm";
    const allowedMimes = new Set(["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/aac", "audio/mpeg", "audio/flac", "audio/3gpp"]);
    const safeMime = allowedMimes.has(cleanMime) ? cleanMime : "audio/webm";

    const systemInstruction = singleWord
      ? `You are a literal speech-to-text transcriber for language pronunciation evaluation (${lang}). Transcribe ONLY the exact single word or short utterance actually spoken in the audio. Do NOT auto-correct pronunciation errors or invent words. If the audio is silent or unintelligible noise, return {"transcript":""}. Respond strictly in JSON: {"transcript":"..."}.`
      : `You are a literal speech-to-text transcriber for language pronunciation evaluation (${lang}). Transcribe verbatim what the speaker actually said in ${lang}, preserving omissions or misspoken words without auto-correcting. If there is only silence or background noise, return {"transcript":""}. Respond strictly in JSON: {"transcript":"..."}.`;

    const contents = [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: safeMime, data: String(audioBase64) } },
          { text: "Transcribe the spoken audio literally into JSON." },
        ],
      },
    ];

    for (const modelName of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      try {
        const ai = getAI(this.app, { backend: new GoogleAIBackend() });
        const model = getGenerativeModel(ai, {
          model: modelName,
          systemInstruction,
          generationConfig: { responseMimeType: "application/json", temperature: 0.0 },
        });
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("transcribe_timeout")), 10000)
        );
        const res = await Promise.race([model.generateContent({ contents }), timeoutPromise]);
        const raw = res?.response?.text ? res.response.text() : "";
        if (raw) {
          const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
          const parsed = JSON.parse(cleaned);
          if (parsed && typeof parsed.transcript === "string") {
            return { ok: true, transcript: parsed.transcript.trim(), model: modelName };
          }
        }
      } catch (err) {
        console.debug(`[TalkFlow Audio STT] ${modelName} fallback:`, err?.message || err);
      }
    }
    return null;
  }
}

if (typeof window !== "undefined") {
  window.initializeApp = initializeApp;
  window.getAnalytics = getAnalytics;
  window.SpeakFlowFirebase = new SpeakFlowFirebaseBridge();
  window.speakFlowFirebase = window.SpeakFlowFirebase;
  window.SpeakFlowFirebase.init();
}
