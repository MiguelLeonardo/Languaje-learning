---
name: mobile-mvp-launchpad
description: Framework reutilizable y económico para desplegar MVPs móviles en Google Play Store (y evolucionar a Capacitor/Expo) usando planes gratuitos (GitHub Actions, Firebase Spark, Bubblewrap TWA, Play Developer API, Sentry). Usar cuando se vaya a preparar, empaquetar, asegurar o publicar cualquier MVP móvil.
---

# Mobile MVP Launchpad — Playbook Reutilizable

Referencia completa del proyecto actual en [docs/07-mobile-mvp-launchpad.md](file:///c:/Users/Lenovo%20LOQ/OneDrive/Escritorio/Antigravity/Speak%20ii/docs/07-mobile-mvp-launchpad.md).

## 1. Selección rápida del envoltorio
1. **Nivel 1 — PWA + TWA (Bubblewrap):** prioridad #1 si la app es web/PWA y las APIs de Chrome real bastan (especialmente si usa `webkitSpeechRecognition`, ya que Android WebView no lo soporta). Costo: USD 25 único (Google Play).
2. **Nivel 2 — Capacitor:** cuando se requieran plugins nativos (ej. grabación + STT simultáneo, BLE, pagos in-app nativos) manteniendo UI web.
3. **Nivel 3 — Expo / React Native + EAS:** apps nativas puras con alta demanda de UI nativa.

## 2. Requisitos mínimos antes de emitir el primer AAB
- **PWA válida:** `public/manifest.webmanifest`, `public/sw.js` (network-first para HTML), iconos 192/512/maskable, `public/privacy.html`.
- **Digital Asset Links:** `public/.well-known/assetlinks.json` servido con `Content-Type: application/json` y **no** excluido por `"ignore": ["**/.*"]` en `firebase.json`.
- **Permisos Android en TWA:** inyectar `android.permission.RECORD_AUDIO` en `AndroidManifest.xml` durante el build de Bubblewrap si la app usa micrófono.
- **Seguridad de BD (5/5):** nunca permitir que el cliente escriba su propio `tier`/`role` en `users/{uid}`; separar `entitlements/{uid}` con `allow write: if false;`, cuotas monotónicas `usage/{YYYY-MM-DD}`, y activar Firebase App Check antes de abrir acceso público a LLMs.
- **Anti-caché de fixes:** `Cache-Control: no-cache` para `/index.html` y `/sw.js`, y `APP_BUILD` visible en Ajustes.
- **Telemetría:** Sentry (sin PII ni audio) + diagnósticos locales copiables.

## 3. Pipeline estándar de despliegue (GitHub Actions)
- Compilar siempre en `ubuntu-latest` (JDK 17 + Android SDK ya incluidos; evita instalaciones pesadas locales).
- Secrets obligatorios: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON`, `FIREBASE_SERVICE_ACCOUNT`.
- 1.ª subida de toda app nueva en Play Console: `track=build-only` → descarga AAB → subida manual a *Internal testing* → copiar SHA-256 de Play App Signing a `assetlinks.json` → a partir de la 2.ª build, publicación automática por API.
- Cuentas personales creadas tras Nov 2023: planificar **≥15 testers en Closed Testing durante 14 días continuos** antes de solicitar Producción.
