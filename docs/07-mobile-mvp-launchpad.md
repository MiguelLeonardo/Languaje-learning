# Framework de Despliegue de MVPs Móviles ("MVP Launchpad")

Guía operativa reutilizable para publicar MVPs móviles en **Google Play Store** con costo mínimo (**USD 25** pago único de cuenta Google Play) usando herramientas líderes con planes gratuitos para entornos pequeños.

---

## 1. Árbol de decisión de empaquetado

| Nivel | Tecnología | Cuándo elegirlo | Costo | Tiempo al primer AAB |
|---|---|---|---|---|
| **Nivel 1 (Recomendado para TalkFlow)** | **PWA + TWA (Bubblewrap)** | La app ya funciona como web/PWA y depende de APIs soportadas por Chrome real (como `webkitSpeechRecognition`, Web Audio, WebRTC). | USD 25 (único) | 1–2 días |
| **Nivel 2** | **Capacitor + Plugins Nativos** | Necesitas APIs nativas que el navegador no da (Bluetooth, background audio, `SpeechRecognizer` nativo + grabación simultánea, Play Billing nativo) reutilizando UI web. | USD 25 (único) | 1–2 semanas |
| **Nivel 3** | **Expo / React Native + EAS** | App nativa de alto rendimiento con animaciones 60fps complejas o equipo dedicado React Native. | USD 25 (+ EAS free tier 30 builds/mes) | >3 semanas |

> **Regla crítica para apps de voz en Android:** Android WebView (usado por Capacitor/Cordova) **no incluye `webkitSpeechRecognition`**. Por eso **TWA** (que corre sobre Chrome real en pantalla completa) es el camino óptimo para MVPs web-first de voz; si mañana quieres grabar y transcribir en paralelo en Android, se salta a Nivel 2 usando `@capacitor-community/speech-recognition` o grabación + Whisper/Google Cloud STT.

---

## 2. Stack Freemium Estándar (Costo mensual: USD 0 en entorno MVP)

| Capa | Herramienta | Límite gratuito útil | Archivo / Integración |
|---|---|---|---|
| Código + CI/CD + Build Android | **GitHub Actions** | 2.000 min/mes (ubuntu trae JDK + Android SDK preinstalados; no instalas Android Studio localmente) | `.github/workflows/ci.yml`, `android-release.yml` |
| Hosting + PWA | **Firebase Hosting** | 10 GB almacenamiento / 360 MB/día + SSL automático + dominio `*.web.app` válido para TWA | `firebase.json`, `public/` |
| Autenticación | **Firebase Auth** | Gratis ilimitado (Anonymous, Google Sign-In, Email/Password) | `public/firebase-config.js` |
| Base de Datos | **Cloud Firestore** | 1 GiB, 50k lecturas/día, 20k escrituras/día | `firestore.rules`, `firestore.indexes.json` |
| Seguridad anti-abuso | **Firebase App Check** | reCAPTCHA v3 (10k/mes gratis) + Play Integrity (gratis) | `firebase-config.js` |
| IA Generativa | **Firebase AI Logic (Gemini)** | Cuota gratuita de Gemini Developer API | `firebase-config.js` |
| Empaquetado Play Store | **Bubblewrap CLI** (Google) | 100 % gratis (open source) | `android/twa-manifest.json` |
| Firma & Distribución | **Play App Signing + Play Developer API** | Gratis tras pago único USD 25 | `r0adkll/upload-google-play` |
| Monitoreo de errores | **Sentry (Developer)** | 5.000 eventos/mes | Plugin MCP Sentry + SDK browser |
| Analítica | **Firebase Analytics (GA4)** | Gratis ilimitado | `firebase-config.js` |

---

## 3. Esquema Operativo de Usuarios, Niveles y Seguridad de BD

### Matriz de niveles (`entitlements/{uid}` + Custom Claims)

| Nivel | Autenticación | Cuota IA/día | Privilegios | Autoridad (quién lo cambia) |
|---|---|---|---|---|
| `guest` | Firebase Anonymous Auth (automático al abrir) | 2 | Práctica + SRS temporal en dispositivo/nube anónima | Automático por defecto |
| `free` | Google Sign-In (vinculando cuenta anónima con `linkWithPopup`/`linkWithRedirect`) | 3 | Sincronización multidispositivo, historial completo | Automático al autenticarse |
| `beta_tester` | Google Sign-In + registro en `entitlements/{uid}` | 20 | Acceso completo (ideal para los **12 testers de Play Store**) | **Sólo Admin** (`scripts/set-user-role.mjs` o Consola Firebase) |
| `pro` | Google Sign-In + suscripción verificada | 40 | Acceso total + futuras funciones premium | **Sólo Servidor / Admin** |
| `admin` | Google Sign-In + Custom Claim `admin: true` | 200 | Modo Dev/Test, diagnóstico avanzado, `admin_content/` (CV) | **Sólo Admin SDK** (`scripts/set-user-role.mjs`) |

### Reglas de oro de seguridad aplicadas en `firestore.rules`
1. **Separación de perfil y autoridad:** el usuario puede editar su perfil en `users/{uid}` (sólo campos whitelisted), pero **nunca** puede escribir `tier`, `role`, `plan` ni `isAdmin`.
2. **Autoridad inmutable desde cliente:** `entitlements/{uid}` tiene `allow write: if false;`.
3. **Cuotas a prueba de reseteo en Spark:** `users/{uid}/usage/{YYYY-MM-DD}` sólo permite `create` con `roleplayCount == 1` y `update` incrementando exactamente `+1`, y prohíbe `delete`.
4. **Historial inmutable:** `attempts/` prohíbe `update` y `delete`; `roleplay_sessions/` valida tipos y límites.
5. **Default deny + límites de tamaño:** todas las cadenas, listas y números tienen cotas estrictas para prevenir DoS/corrupción, y cualquier ruta no declarada queda denegada.

---

## 4. Matriz de Conexiones y Autorizaciones (Fase D — Paso a paso)

| Servicio | Tipo de conexión | Acción única del dueño del proyecto | Secreto / dónde se guarda |
|---|---|---|---|
| **Firebase** | MCP (`.mcp.json` + plugin) + `firebase` CLI | 1. `firebase login`<br>2. Activar **Anonymous** y **Google** en *Authentication → Sign-in method*<br>3. Verificar que `shadowing-efcab.web.app` y `localhost` estén en *Authorized domains*<br>4. Activar **App Check** (reCAPTCHA v3) y pegar site key en `window.TALKFLOW_APP_CHECK_SITE_KEY`<br>5. Desplegar reglas: `npm run deploy:rules` | `FIREBASE_SERVICE_ACCOUNT` en GitHub Secrets (ya referenciado en `firebase-deploy.yml`) |
| **Google Cloud (`shadowing-efcab`)** | Consola Web (sin instalar `gcloud`) | 1. *APIs & Services → Credentials*: restringir la API Key web `AIzaSy…` a `https://shadowing-efcab.web.app/*`, `https://shadowing-efcab.firebaseapp.com/*`, `http://localhost:*`<br>2. Habilitar **Google Play Android Developer API**<br>3. Crear Service Account `play-publisher@shadowing-efcab.iam.gserviceaccount.com` → generar llave JSON<br>4. Crear alerta de presupuesto de $1 y $5 en Billing | `PLAY_SERVICE_ACCOUNT_JSON` en GitHub Secrets |
| **Google Play Console** | API directa vía GitHub Action (`r0adkll/upload-google-play`) | 1. Crear cuenta **Personal** (USD 25 + verificación de identidad)<br>2. Crear app **TalkFlow** con package `com.talkflow.english`<br>3. *Users and permissions → Invite new users*: invitar a `play-publisher@...` con permisos de *Releases (Testing tracks + Production)* | Usa `PLAY_SERVICE_ACCOUNT_JSON` |
| **Upload Keystore Android** | GitHub Secrets (compila en la nube) | Generar una sola vez (en CI o con JDK `keytool`):<br>`keytool -genkeypair -v -keystore android.keystore -alias talkflow-upload -keyalg RSA -keysize 2048 -validity 10000`<br>Convertir a Base64: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("android.keystore"))` y guardar backup offline seguro | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`talkflow-upload`), `ANDROID_KEY_PASSWORD` |
| **GitHub CLI (`gh`)** | CLI local (`winget install GitHub.cli`) | `gh auth login` → permite cargar secrets y disparar `android-release.yml` desde terminal | Keyring del SO |
| **Sentry** | Plugin MCP Antigravity + SDK Browser | 1. Instalar plugin Sentry desde el Marketplace<br>2. Crear proyecto *Browser JavaScript* → copiar DSN público<br>3. Pegar DSN en `window.TALKFLOW_SENTRY_DSN` en `public/index.html` y ejecutar `npm run sync:frontend` | DSN público (seguro en frontend; PII desactivado) |

---

## 5. Checklist de Lanzamiento en Google Play (Cuenta Personal)

### A. Primera build y Digital Asset Links (Fase E)
1. Ejecutar workflow **Android TWA Release** con `track = build-only`, `version_name = 1.0.0`.
2. Descargar el artifact `android/app-release-bundle.aab`.
3. Subir ese **primer AAB manualmente** en *Play Console → Testing → Internal testing* (requisito de Google: la API no puede crear el primer release de una app nueva).
4. En *Play Console → Setup → App signing*, copiar el **SHA-256 certificate fingerprint** de la *App signing key certificate*.
5. Pegarlo en `public/.well-known/assetlinks.json`, ejecutar `npm run deploy:firebase` y verificar que `https://shadowing-efcab.web.app/.well-known/assetlinks.json` devuelve `200 OK` con `application/json`.
6. A partir de la segunda build, GitHub Actions sube automáticamente eligiendo `track = internal`, `alpha` o `production`.

### B. Ficha obligatoria de Play Console
- **Política de Privacidad:** `https://shadowing-efcab.web.app/privacy.html`
- **Data Safety (Seguridad de los datos):**
  - Audio: no recopilado en servidores (procesamiento efímero por reconocimiento del dispositivo).
  - Información personal: Nombre / User ID (opcional al vincular Google Sign-In, cifrado en tránsito, eliminable bajo solicitud).
  - Diagnósticos: registros de fallos / rendimiento (Sentry / Firebase Analytics, sin PII).
- **App Content:** Clasificación IARC (Todos / 13+), Declaración de anuncios (No contiene anuncios), Público objetivo (13+).
- **Assets gráficos:** Ícono 512×512 (`public/icons/icon-512.png`), Feature Graphic 1024×500 y mínimo 2 capturas de teléfono (tomadas con Chrome DevTools MCP en emulación Pixel 7).

### C. Gate obligatorio de cuentas personales: 12 testers × 14 días (Fase F)
1. Crear un **Google Group** con 15–20 correos de testers (margen de seguridad por si alguno se sale).
2. En *Play Console → Testing → Closed testing*, asociar el Google Group, subir el AAB vía workflow (`track = alpha`) y compartir el **enlace oficial de opt-in**.
3. Promover a los testers a `beta_tester` con `node scripts/set-user-role.mjs --email=... --tier=beta_tester`.
4. Verificar que **≥12 testers** permanezcan inscritos y usen la app durante **14 días consecutivos** (si baja a 11 el contador se reinicia).
5. Al día 15, completar el formulario de acceso a Producción y publicar.
