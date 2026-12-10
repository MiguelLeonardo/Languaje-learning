---
name: speakflow-voice-flow
description: Invariantes y arquitectura del flujo de voz estabilizado de TalkFlow/SpeakFlow (MicPolicy única, cero grabación paralela en móvil, reintentos acotados sin resultado, primeMicPermissionOnce, telemetría, auto-captura tras TTS, auto-envío de 4s y aislamiento del entrenador palabra por palabra). Usar siempre que se audite, modifique o despliegue código de voz.
---

# TalkFlow / SpeakFlow Voice Flow — Invariantes Protegidas en CI

Este skill protege el motor de voz en `public/index.html` (fuente única de verdad; sincronizar con `npm run sync:frontend` hacia `backend/app/static/index.html`).

> **Regla obligatoria antes de cada deploy:** ejecutar `npm run sync:frontend && npm run check:voice` (y `npm run test:voice` si se modificó lógica de micrófono).

## 1. `MicPolicy` — Fuente única de verdad (Invariante #3 endurecido)
- `MicPolicy.isMobile()` delega en `isAndroidBrowser()` (Android, iOS y `navigator.userAgentData.mobile`).
- `MicPolicy.allowParallelRecorder()` devuelve `false` **siempre** en móvil; en escritorio solo se desactiva con modo compatibilidad manual (`sf_manual_compat='1'`) o `>=2` errores `audio-capture` en sesión.
- `MicPolicy.allowSingleStreamRecorder()` habilita en móvil online la captura continua de **flujo único** (`recordSingleStreamAudio`: `MediaRecorder` exclusivo con **0 `SpeechRecognition` en paralelo** + `SpeakFlowFirebase.transcribeUserAudio`), preservando la grabación real del usuario y eliminando el sonido de iteración de Android.
- **Prohibido** borrar `localStorage.sf_no_parallel_rec` al iniciar la página.
- **Prohibido** abrir `getUserMedia` / `MediaRecorder` en paralelo con `SpeechRecognition` en móvil en cualquiera de las 4 rutas (`recordWithMicrophone`, `recordSingleWord`, `recordWarmupTurn`, `VoiceSession`).
- **Prohibido** hacer fallback silencioso a TTS (`speakText`) en `togglePlayUserAudio()` o `playSingleWordAudio()` fingiendo ser la voz real del usuario.
- Todo `getUserMedia(` debe vivir exclusivamente dentro de `ensureMicPermission`, `primeMicPermissionOnce` o `diagnoseMicrophone`.

## 2. Permiso inicial, captura continua y reintentos mínimos en móvil
- **`primeMicPermissionOnce()`**: en la primera captura móvil (cuando `permissions.query({name:'microphone'})` no está en `granted`), solicita el permiso una sola vez, detiene los tracks y espera `300 ms` antes de invocar `rec.start()`.
- **Captura continua en móvil (online)**: `recordSingleStreamAudio` abre el micrófono una sola vez (`mobileInitialWaitMs: 15000`, `mobileSilenceDelayMs: 5500`, `mobileMaxWaitMs: 40000` en frase; `singleWordInitialWaitMs: 10000`, `singleWordSilenceMs: 3200` en palabra), evitando reaperturas sonoras.
- **Fallback offline móvil (`SpeechRecognition`-only)**:
  - Si **ya hubo voz**, finaliza de inmediato (cero bucle de beeps de Android).
  - Si **no hubo voz todavía**, permite máximo `MicPolicy.maxEmptyRestarts()` (`1`) recuperación a `250 ms` para tolerar `no-speech` temprano o handoff del foco de audio sin iterar.
- **`MicTelemetry` + `APP_BUILD`**: guarda los últimos 30 eventos en `localStorage.sf_mic_log`, muestra `APP_BUILD` y botón **Copiar diagnóstico** en Ajustes, y reporta errores graves a Sentry (sin audio ni PII).

## 3. Auto-captura limpia tras locución de la IA (`VoiceSession`)
- `getRecognizer(forceNew = true)` desvincula `onresult`/`onerror`/`onend` de la instancia previa antes de `.stop()`.
- `speakAiUtterance(text, onEnded)` detiene la escucha antes de hablar y espera `350 ms` en móvil (`100 ms` en desktop) antes de reabrir `VoiceSession.startListening()`.
- Si `onend` móvil llega sin texto en los primeros `15 s`, permite 1 reintento automático antes de pasar a pausa.

## 4. Auto-envío de 4 segundos (`4000 ms`)
- En `5. Conversa` (`VoiceSession`) y Ejercicios (`recordWithMicrophone`) y Calentamiento (`startWarmupSpeech`), el temporizador de silencio tras el último resultado es `4000 ms`.

## 5. Conversación en 2 etapas y Aislamiento del Entrenador Palabra por Palabra
- Etapa 1 (`keywords`) oculta la frase completa y reproduce sólo la palabra clave; Etapa 2 (`unassisted`) transiciona automáticamente sin pistas.
- `clearWordTrainerAudio()` revoca `ObjectURL` y limpia `state.wordTrainerTakes` al cambiar de frase, etapa o grabar una frase completa.
