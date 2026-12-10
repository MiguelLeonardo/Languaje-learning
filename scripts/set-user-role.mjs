#!/usr/bin/env node
/**
 * Operational Helper — Manage TalkFlow user tiers (beta_tester, pro, free) and Admin claim.
 *
 * Prerequisites (one-time, local machine only — NEVER commit service account JSON):
 *   1. Firebase Console -> Project Settings -> Service accounts -> Generate new private key
 *   2. Set env var: $env:GOOGLE_APPLICATION_CREDENTIALS="C:\path\to\shadowing-efcab-admin.json"
 *   3. Install once in a local tool folder or run: npm install --no-save firebase-admin
 *
 * Examples:
 *   node scripts/set-user-role.mjs --email=tu@gmail.com --tier=admin --admin=true
 *   node scripts/set-user-role.mjs --email=tester1@gmail.com --tier=beta_tester --limit=20
 *   node scripts/set-user-role.mjs --uid=abc123 --tier=pro --days=30
 */

function parseArgs(argv) {
  const out = {};
  for (const arg of argv.slice(2)) {
    const m = arg.match(/^--([^=]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const args = parseArgs(process.argv);
if (!args.email && !args.uid) {
  console.log('Usage: node scripts/set-user-role.mjs (--email=USER@MAIL | --uid=UID) --tier=free|beta_tester|pro|admin [--admin=true|false] [--limit=20] [--days=30]');
  process.exit(1);
}

const allowedTiers = ['free', 'beta_tester', 'pro', 'admin'];
const tier = args.tier || 'beta_tester';
if (!allowedTiers.includes(tier)) {
  console.error(`Invalid --tier="${tier}". Allowed: ${allowedTiers.join(', ')}`);
  process.exit(1);
}

let admin;
try {
  admin = (await import('firebase-admin')).default;
} catch (_) {
  console.error('Missing dependency "firebase-admin". Run: npm install --no-save firebase-admin');
  process.exit(1);
}

if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  console.error('Set GOOGLE_APPLICATION_CREDENTIALS pointing to your Firebase Admin Service Account JSON.');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.applicationDefault(),
  projectId: process.env.FIREBASE_PROJECT_ID || 'shadowing-efcab',
});

const auth = admin.auth();
const db = admin.firestore();

const userRecord = args.uid
  ? await auth.getUser(args.uid)
  : await auth.getUserByEmail(args.email);

const setAdminClaim = args.admin === 'true' || tier === 'admin';
const revokeAdminClaim = args.admin === 'false';

if (setAdminClaim || revokeAdminClaim) {
  const currentClaims = userRecord.customClaims || {};
  await auth.setCustomUserClaims(userRecord.uid, {
    ...currentClaims,
    admin: setAdminClaim,
  });
  console.log(`Updated Custom Claims for ${userRecord.uid}: admin=${setAdminClaim}`);
}

const defaultLimits = { free: 3, beta_tester: 20, pro: 40, admin: 200 };
const dailyRoleplayLimit = args.limit ? parseInt(args.limit, 10) : defaultLimits[tier];
const validUntil = args.days
  ? new Date(Date.now() + parseInt(args.days, 10) * 86400 * 1000).toISOString()
  : null;

const entitlementDoc = {
  tier,
  role: setAdminClaim ? 'admin' : 'learner',
  dailyRoleplayLimit,
  validUntil,
  updatedAt: new Date().toISOString(),
};

await db.collection('entitlements').doc(userRecord.uid).set(entitlementDoc, { merge: true });
console.log(`Updated entitlements/${userRecord.uid}:`, JSON.stringify(entitlementDoc, null, 2));
console.log('Note: if you changed admin claims, the user should sign out and sign in again to refresh their ID token.');
