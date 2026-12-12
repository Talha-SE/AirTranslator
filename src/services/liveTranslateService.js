/**
 * Gemini 3.5 Live Translate Service — DIRECT API STREAM
 *
 * A separate, self-contained implementation for the
 * `gemini-3.5-live-translate-preview` model. This model behaves differently
 * from the turn-based models (Flash Live / Native Audio) handled by
 * voiceCallTranslationService.js:
 *
 *   • Continuous stream processing — translates AS the speaker talks,
 *     no waiting for silence or turn boundaries (per Google docs).
 *   • Audio input ONLY — no system instructions, no text seeding,
 *     no tools. A direct link to the API, nothing in between.
 *   • No VAD / no noise filtering / no gain boost — the model itself is
 *     designed to filter background noise and detect the spoken language.
 *   • translationConfig.targetLanguageCode — the user picks the OUTPUT
 *     language in the dashboard; the source language is auto-detected.
 *   • Voice replication — the model speaks in the original speaker's own
 *     voice, so there is no voice selection for this model.
 *
 * Audio format (per Google docs):
 *   Input : raw 16-bit little-endian PCM @ 16kHz mono, sent in ~100ms chunks
 *   Output: raw 16-bit little-endian PCM @ 24kHz mono
 *
 * This file does NOT modify or depend on voiceCallTranslationService.js —
 * the other models keep their existing pipeline untouched.
 */

const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
  NoSubscriberBehavior,
} = require('@discordjs/voice');
const prism = require('prism-media');
const { GoogleGenAI } = require('@google/genai');
const { Readable, PassThrough } = require('stream');
const { EmbedBuilder } = require('discord.js');
const Server = require('../models/Server');
const VoiceCallTranslation = require('../models/VoiceCallTranslation');
const { ensureResetIfExpired, recordMonthlyUsage, FREE_MONTHLY_LIMIT_MINUTES } = require('../utils/vctQuota');

// Optional native Opus decoder (falls back to prism-media pure JS)
let OpusDecoderClass = null;
try {
  const opusPkg = require('@discordjs/opus');
  OpusDecoderClass = opusPkg?.OpusDecoder || opusPkg?.default?.OpusDecoder || null;
} catch (e) {
  OpusDecoderClass = null;
}

// ==============================
// Configuration
// ==============================
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

/** The model ids supported by this direct live-translate service */
const LIVE_TRANSLATE_4_MODEL_ID = 'gemini-4-live-translate';
const LIVE_TRANSLATE_MODEL_ID = 'gemini-3.5-live-translate-preview';
const LIVE_TRANSLATE_MODEL_IDS = new Set([LIVE_TRANSLATE_4_MODEL_ID, LIVE_TRANSLATE_MODEL_ID]);

const GEMINI_INPUT_RATE = 16000;   // 16kHz PCM in (per Google docs)
const GEMINI_OUTPUT_RATE = 24000;  // 24kHz PCM out (per Google docs)
const PCM_SAMPLE_RATE = 48000;     // Discord audio
const DISCORD_FRAME_SIZE = 960;    // 20ms at 48kHz

/** Send audio in chunks of 500ms */
const SEND_CHUNK_MS = 500;
const SEND_CHUNK_BYTES_16K = GEMINI_INPUT_RATE * 2 * (SEND_CHUNK_MS / 1000);   // 16000 B
/** Accumulate 500ms of 48kHz PCM before downsampling (better resampler quality) */
const ACCUMULATE_BYTES_48K = PCM_SAMPLE_RATE * 2 * (SEND_CHUNK_MS / 1000);     // 48000 B

/** Gentle input gain so quiet Discord mics are clearly recognized by Gemini */
const INPUT_AUDIO_GAIN = 1.6;
/** Pre-allocated 500ms 16kHz silence frame */
const SILENCE_CHUNK_16K = Buffer.alloc(SEND_CHUNK_BYTES_16K);
/** Duration to stream silence frames after user stops talking so Gemini's VAD completes the utterance */
const SILENCE_TAIL_STREAM_MS = 3000;
/** Periodic silence heartbeat to keep Gemini Live WebSocket warm during quiet periods */
const GEMINI_WS_HEARTBEAT_MS = 4000;

/** Minimum translated audio before playback starts (0.3s at 24kHz 16-bit mono) */
const MIN_STREAMING_BUFFER_BYTES = GEMINI_OUTPUT_RATE * 2 * 0.3;
/** Playback slice duration — bounded so long sessions stay responsive */
const PLAYBACK_CHUNK_SECONDS = 1.0;
/** Silence tail to prevent Opus interpolation artifacts at end of speech */
const SILENCE_TAIL_MS = 100;
/** Time after last Gemini audio chunk before closing continuous PassThrough stream */
const PLAYBACK_IDLE_CLOSE_MS = 750;
/** Turn-gated playback: pause threshold after user stops speaking before playing translation */
const SPEAKER_PAUSE_THRESHOLD_MS = 500;

/** Buffer caps — protect memory if playback ever lags behind */
const MAX_BUFFER_SIZE = GEMINI_OUTPUT_RATE * 2 * 1200; // ~57.6MB (~20 min)
const MAX_TRANSLATED_CHUNKS = 2000;

/** Gemini reconnection */
const MAX_RECONNECT_ATTEMPTS = 8;
const RECONNECT_BASE_DELAY_MS = 1000;

/** Session timeout: 6 hours (same cap as the other models) */
const SESSION_MAX_DURATION_MS = 6 * 60 * 60 * 1000;

/** Keep-alive silence interval */
const KEEP_ALIVE_INTERVAL_MS = 45000;

/**
 * Map dashboard language codes to the BCP-47 codes supported by
 * gemini-3.5-live-translate-preview (see Google docs supported languages).
 */
const BCP47_OVERRIDES = {
  'tl': 'fil',      // Filipino
  'zh': 'zh-Hans',  // Chinese (Simplified)
  'zh-tw': 'zh-Hant', // Chinese (Traditional)
  'pt': 'pt-PT',    // Portuguese (Portugal)
};

function toBcp47(langCode) {
  if (!langCode) return 'en';
  return BCP47_OVERRIDES[langCode] || langCode;
}

function toDisplayLanguageName(langCode) {
  if (!langCode) return 'English';
  const bcp = toBcp47(langCode);
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(bcp);
    if (name) return name;
  } catch (_) {}
  return String(langCode);
}

function buildBidirectionalSystemInstruction(lang1Code, lang2Code) {
  const lang1 = toDisplayLanguageName(lang1Code);
  const lang2 = toDisplayLanguageName(lang2Code);
  return [
    `You are a real-time bidirectional voice translator between ${lang1} and ${lang2}.`,
    `Auto-detect the spoken language:`,
    `- If the user speaks ${lang1}, translate it into ${lang2}.`,
    `- If the user speaks ${lang2}, translate it into ${lang1}.`,
    `- If the user speaks any other language, stay completely silent and output nothing.`,
    `Output only the translated speech.`
  ].join('\n');
}

// ==============================
// Cached GoogleGenAI client
// ==============================
let cachedGenAIClient = null;
function getGenAIClient() {
  if (!cachedGenAIClient) {
    cachedGenAIClient = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
  }
  return cachedGenAIClient;
}

// ==============================
// Active sessions (independent of the other models' map)
// ==============================
const activeSessions = new Map();
const startLocks = new Map();
const loggerCache = new Map();

function getLogger(guildId) {
  const cacheKey = guildId || '__global__';
  if (loggerCache.has(cacheKey)) return loggerCache.get(cacheKey);
  const scope = guildId ? `live-translate:${guildId}` : 'live-translate';
  const C = { reset: '\x1b[0m', dim: '\x1b[2m', gray: '\x1b[90m', blue: '\x1b[34m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m' };
  const logger = {
    debug: (m) => console.log(`${C.dim}${new Date().toISOString()}${C.reset} ${C.gray}🐛 DEBUG${C.reset} ${C.dim}[${scope}]${C.reset} ${m}`),
    info: (m) => console.log(`${C.dim}${new Date().toISOString()}${C.reset} ${C.blue}ℹ️ INFO${C.reset} ${C.dim}[${scope}]${C.reset} ${m}`),
    success: (m) => console.log(`${C.dim}${new Date().toISOString()}${C.reset} ${C.green}✅ SUCCESS${C.reset} ${C.dim}[${scope}]${C.reset} ${m}`),
    warn: (m) => console.log(`${C.dim}${new Date().toISOString()}${C.reset} ${C.yellow}⚠️ WARN${C.reset} ${C.dim}[${scope}]${C.reset} ${m}`),
    error: (m) => console.log(`${C.dim}${new Date().toISOString()}${C.reset} ${C.red}❌ ERROR${C.reset} ${C.dim}[${scope}]${C.reset} ${m}`),
  };
  loggerCache.set(cacheKey, logger);
  return logger;
}

// ==============================
// Audio helpers (stateful glitch-free integer resampling)
// ==============================

/**
 * Downsample 48kHz 16-bit mono PCM → 16kHz 16-bit mono PCM (exact 3:1 ratio)
 * with 3-tap triangular anti-aliasing filter and soft-clipped input gain.
 */
function downsample48kTo16kMono(input48k, gain = INPUT_AUDIO_GAIN) {
  if (!input48k || input48k.length < 6) return Buffer.alloc(0);
  const outSamples = Math.floor(input48k.length / 6);
  const output = Buffer.allocUnsafe(outSamples * 2);

  for (let i = 0; i < outSamples; i++) {
    const byteIdx = i * 6;
    const s0 = input48k.readInt16LE(byteIdx);
    const s1 = input48k.readInt16LE(byteIdx + 2);
    const s2 = input48k.readInt16LE(byteIdx + 4);
    // 3-tap low-pass filter: (s0 + 2*s1 + s2) / 4
    let val = Math.round(((s0 + (s1 << 1) + s2) >> 2) * gain);
    if (val > 32767) val = 32767;
    else if (val < -32768) val = -32768;
    output.writeInt16LE(val, i * 2);
  }
  return output;
}

/**
 * Upsample 24kHz 16-bit mono PCM → 48kHz 16-bit stereo PCM (exact 1:2 ratio)
 * preserving the last sample across chunk boundaries so chunks join with
 * zero discontinuity, zero clicks, and zero filter reset gaps.
 */
function upsample24kTo48kStereo(state, pcm24k) {
  if (!pcm24k || pcm24k.length < 2) return Buffer.alloc(0);
  const numSamples = Math.floor(pcm24k.length / 2);
  const stereo48k = Buffer.allocUnsafe(numSamples * 8);
  let prev = state.lastUpsampleSample || 0;

  for (let i = 0; i < numSamples; i++) {
    const curr = pcm24k.readInt16LE(i * 2);
    const mid = (prev + curr) >> 1;
    const outOffset = i * 8;
    // Frame 1: interpolated midpoint (Left + Right)
    stereo48k.writeInt16LE(mid, outOffset);
    stereo48k.writeInt16LE(mid, outOffset + 2);
    // Frame 2: current sample (Left + Right)
    stereo48k.writeInt16LE(curr, outOffset + 4);
    stereo48k.writeInt16LE(curr, outOffset + 6);
    prev = curr;
  }

  state.lastUpsampleSample = prev;
  return stereo48k;
}

function createOpusDecoder() {
  if (OpusDecoderClass) {
    try {
      const native = new OpusDecoderClass({ rate: PCM_SAMPLE_RATE, channels: 1 });
      if (native && typeof native.pipe === 'function') return native;
    } catch (e) { /* fall through to prism-media */ }
  }
  return new prism.opus.Decoder({ frameSize: DISCORD_FRAME_SIZE, channels: 1, rate: PCM_SAMPLE_RATE });
}

// ==============================
// Continuous Smooth Playback Engine (24kHz PCM → 48kHz Stereo PassThrough)
// ==============================

/**
 * Start a single continuous PassThrough stream for the current utterance so
 * @discordjs/voice encodes an unbroken Opus stream without stopping/restarting
 * between Gemini's 250ms chunks.
 */
function startContinuousPlaybackStream(state) {
  const log = getLogger(state.guildId);
  if (state.playbackMonitorInterval) {
    clearInterval(state.playbackMonitorInterval);
    state.playbackMonitorInterval = null;
  }

  const stream = new PassThrough({ highWaterMark: 1024 * 1024 * 2 }); // 2MB (~10s stereo buffer)
  stream.on('error', (err) => {
    log.debug(`⚠️ [Live Translate] playback PassThrough error: ${err.message}`);
  });

  state.playbackStream = stream;
  const resource = createAudioResource(stream, { inputType: StreamType.Raw });
  state.audioPlayer.play(resource);

  // Monitor idle timeout after Gemini finishes sending audio chunks.
  // Once the utterance is complete and no new chunks arrive for PLAYBACK_IDLE_CLOSE_MS,
  // append a short silence tail (to prevent Opus truncation) and close the stream cleanly.
  state.playbackMonitorInterval = setInterval(() => {
    if (!state.isRunning || state.playbackStream !== stream || stream.destroyed || stream.writableEnded) {
      if (state.playbackMonitorInterval) {
        clearInterval(state.playbackMonitorInterval);
        state.playbackMonitorInterval = null;
      }
      return;
    }

    if (state.gatedPlaybackQueue && state.gatedPlaybackQueue.length > 0) {
      // Audio is still held in the gate while user is speaking — do not close stream
      return;
    }

    const elapsedSinceChunk = Date.now() - (state.lastAudioChunkAt || 0);

    if (elapsedSinceChunk >= PLAYBACK_IDLE_CLOSE_MS) {
      // Utterance finished and no new audio received — append small silence tail and close cleanly
      try {
        const tailSamples = Math.floor(PCM_SAMPLE_RATE * (SILENCE_TAIL_MS / 1000));
        stream.write(Buffer.alloc(tailSamples * 4));
        stream.end();
      } catch (e) { /* ignore */ }
      state.playbackStream = null;
      state.lastUpsampleSample = 0;
      if (state.playbackMonitorInterval) {
        clearInterval(state.playbackMonitorInterval);
        state.playbackMonitorInterval = null;
      }
    }
  }, 100);
}

function stopContinuousPlaybackStream(state) {
  if (state.playbackMonitorInterval) {
    clearInterval(state.playbackMonitorInterval);
    state.playbackMonitorInterval = null;
  }
  if (state.gatedPlaybackTimer) {
    clearTimeout(state.gatedPlaybackTimer);
    state.gatedPlaybackTimer = null;
  }
  state.gatedPlaybackQueue = [];
  if (state.playbackStream) {
    try { state.playbackStream.end(); } catch (e) { /* ignore */ }
    try { state.playbackStream.destroy(); } catch (e) { /* ignore */ }
    state.playbackStream = null;
  }
  state.lastUpsampleSample = 0;
}

/**
 * Write upsampled 48kHz stereo PCM directly to the active PassThrough stream.
 */
function writeToPlaybackStream(state, stereo48k) {
  if (!state.isRunning || !stereo48k || stereo48k.length === 0) return;

  if (
    !state.playbackStream ||
    state.playbackStream.destroyed ||
    state.playbackStream.writableEnded ||
    state.audioPlayer.state.status === AudioPlayerStatus.Idle
  ) {
    startContinuousPlaybackStream(state);
  }

  try {
    state.playbackStream.write(stereo48k);
  } catch (err) {
    getLogger(state.guildId).error(`❌ [Live Translate] stream write error: ${err.message}`);
  }
}

/**
 * Release and play all audio chunks that were held while the user was speaking.
 */
function flushGatedPlayback(state) {
  if (state.gatedPlaybackTimer) {
    clearTimeout(state.gatedPlaybackTimer);
    state.gatedPlaybackTimer = null;
  }

  if (!state.gatedPlaybackQueue || state.gatedPlaybackQueue.length === 0) return;

  const queue = state.gatedPlaybackQueue;
  state.gatedPlaybackQueue = [];
  state.lastAudioChunkAt = Date.now();

  getLogger(state.guildId).debug(`▶️ [Live Translate] Turn-Gated Playback released (${queue.length} chunks) — speaker paused`);

  for (const chunk of queue) {
    writeToPlaybackStream(state, chunk);
  }
}

/**
 * Schedule release of gated audio once the speaker has paused for at least SPEAKER_PAUSE_THRESHOLD_MS.
 */
function scheduleGatedPlaybackFlush(state) {
  if (state.gatedPlaybackTimer) return;

  const elapsed = Date.now() - (state.lastUserSpeechTime || 0);
  const remaining = Math.max(25, SPEAKER_PAUSE_THRESHOLD_MS - elapsed + 25);

  state.gatedPlaybackTimer = setTimeout(() => {
    state.gatedPlaybackTimer = null;
    const now = Date.now();
    if (now - (state.lastUserSpeechTime || 0) >= SPEAKER_PAUSE_THRESHOLD_MS) {
      flushGatedPlayback(state);
    } else {
      scheduleGatedPlaybackFlush(state);
    }
  }, remaining);
}

/**
 * Push translated 24kHz audio from Gemini into the playback engine.
 * Uses Turn-Gated Playback: holds audio in memory while the user is actively
 * speaking so the bot NEVER talks over the speaker. Plays immediately when the user pauses.
 */
function pushAudioToPlayback(state, pcm24k) {
  if (!state.isRunning || !pcm24k || pcm24k.length === 0) return;

  const stereo48k = upsample24kTo48kStereo(state, pcm24k);
  if (stereo48k.length === 0) return;

  state.totalAudioReceived += pcm24k.length;
  state.lastAudioChunkAt = Date.now();

  const isSpeaking = (Date.now() - (state.lastUserSpeechTime || 0)) < SPEAKER_PAUSE_THRESHOLD_MS;

  if (isSpeaking) {
    // Speaker is actively talking — gate audio in memory so the speaker is never interrupted
    if (!state.gatedPlaybackQueue) state.gatedPlaybackQueue = [];
    state.gatedPlaybackQueue.push(stereo48k);
    scheduleGatedPlaybackFlush(state);
    return;
  }

  // Speaker has paused — flush any previously gated chunks first
  flushGatedPlayback(state);

  // Send current chunk directly to stream
  writeToPlaybackStream(state, stereo48k);
}

function flushStreamingBuffer(state) {
  // Continuous stream plays immediately on arrival; nothing stays stranded in a threshold buffer.
}

function normalizeLang(code) {
  if (!code) return '';
  return code.toLowerCase().split('-')[0].trim();
}

/**
 * Detect zero-filled / muted PCM buffers emitted by Gemini Live Translate.
 * When echoTargetLanguage:false suppresses a session (or after speech finishes),
 * Gemini still streams 12,000-byte inlineData buffers filled with near-zero samples
 * or an occasional low-level codec click. Require at least 12 samples > 220 (~-43 dBFS).
 */
function isSilentPcmChunk(pcmBuffer, threshold = 220, minActiveSamples = 12) {
  if (!pcmBuffer || pcmBuffer.length < 2) return true;
  let activeCount = 0;
  for (let i = 0; i < pcmBuffer.length - 1; i += 2) {
    const sample = pcmBuffer.readInt16LE(i);
    if (sample > threshold || sample < -threshold) {
      activeCount++;
      if (activeCount >= minActiveSamples) return false;
    }
  }
  return true;
}

function detectScript(text) {
  if (!text) return null;
  // Arabic / Urdu / Persian script
  if (/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/u.test(text)) return 'arabic';
  // Devanagari (Hindi, etc.)
  if (/[\u0900-\u097F]/u.test(text)) return 'devanagari';
  // Cyrillic (Russian, Ukrainian, etc.)
  if (/[\u0400-\u04FF]/u.test(text)) return 'cyrillic';
  // CJK (Chinese, Japanese, Korean)
  if (/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/u.test(text)) return 'cjk';
  // Latin (English, Spanish, French, German, Italian, etc.)
  if (/[a-zA-Z]/u.test(text)) return 'latin';
  return null;
}

function getExpectedScriptForLang(langCode) {
  const norm = normalizeLang(langCode);
  if (['ur', 'ar', 'fa'].includes(norm)) return 'arabic';
  if (['hi', 'mr', 'ne'].includes(norm)) return 'devanagari';
  if (['ru', 'uk', 'bg'].includes(norm)) return 'cyrillic';
  if (['zh', 'ja', 'ko'].includes(norm)) return 'cjk';
  return 'latin';
}

function isTextEcho(inputText, outputText) {
  if (!inputText || !outputText) return false;
  const normIn = inputText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  const normOut = outputText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  if (!normIn || !normOut) return false;

  // 1. Direct substring / prefix match (handles streaming partials and CJK scripts)
  if (normIn === normOut) return true;
  const shorter = normIn.length <= normOut.length ? normIn : normOut;
  const longer = normIn.length <= normOut.length ? normOut : normIn;
  if (shorter.length >= 2 && longer.includes(shorter)) return true;

  // 2. Word-level overlap
  const inWords = normIn.split(' ').filter(Boolean);
  const outWords = normOut.split(' ').filter(Boolean);
  if (inWords.length > 0 && outWords.length > 0) {
    const inSet = new Set(inWords);
    const common = outWords.filter((w) => inSet.has(w)).length;
    const overlapRatio = common / Math.min(inWords.length, outWords.length);
    if (overlapRatio >= 0.5) return true;
  }

  return false;
}

/**
 * Bidirectional Turn Arbiter
 *
 * Coordinates dual Gemini Live sessions to prevent simultaneous overlapping speech
 * while guaranteeing no valid translation is ever dropped:
 *   • Strictly validates detected language codes against the two configured languages
 *     (ignoring hallucinated 3rd-party codes).
 *   • Only locks out a session once actual audio is ready to play (so a silent
 *     session can never mute a session that has audio).
 *   • Automatically switches if a new speaker responds in the opposite language.
 */
class TurnArbiter {
  constructor(state, lang1, lang2) {
    this.state = state;
    this.log = getLogger(state.guildId);
    this.lang1 = normalizeLang(lang1); // Target language of AI-1
    this.lang2 = normalizeLang(lang2); // Target language of AI-2
    this.activeWinner = null;
    this.lastWinner = 'AI-1';
    this.lastWinnerAudioAt = 0;
    this.turnTimeout = null;
    this.decisionTimer = null;

    this.sessions = {
      'AI-1': { targetLang: this.lang1, expectedInputLang: this.lang2, buffer: [], isEcho: false, inputText: '', outputText: '', detectedLang: null },
      'AI-2': { targetLang: this.lang2, expectedInputLang: this.lang1, buffer: [], isEcho: false, inputText: '', outputText: '', detectedLang: null },
    };
  }

  getOtherId(sessionId) {
    return sessionId === 'AI-1' ? 'AI-2' : 'AI-1';
  }

  getReferenceInputText(sessionId) {
    const s = this.sessions[sessionId];
    const other = this.sessions[this.getOtherId(sessionId)];
    return s?.inputText || other?.inputText || '';
  }

  getInferredSpokenLanguage() {
    const s1 = this.sessions['AI-1'];
    const s2 = this.sessions['AI-2'];

    // 1. Explicit languageCode from Gemini transcription
    if (s1.detectedLang) return s1.detectedLang;
    if (s2.detectedLang) return s2.detectedLang;

    // 2. Script detection from input text (e.g. Urdu/Arabic script vs Latin English script)
    const text1 = s1.inputText || '';
    const text2 = s2.inputText || '';
    const combinedInput = (text1 + ' ' + text2).trim();

    if (combinedInput) {
      const script1 = getExpectedScriptForLang(this.lang1);
      const script2 = getExpectedScriptForLang(this.lang2);

      if (script1 !== script2) {
        const textScript = detectScript(combinedInput);
        if (textScript === script1) return this.lang1;
        if (textScript === script2) return this.lang2;
      }
    }

    return null;
  }

  handleInputTranscription(sessionId, trans) {
    const s = this.sessions[sessionId];
    if (!s) return;

    this.resetTurnTimeout(1000);

    const detected = trans.languageCode ? normalizeLang(trans.languageCode) : null;

    if (trans.text) s.inputText += (s.inputText ? ' ' : '') + trans.text;
    // Only trust detectedLang if it matches one of the two configured languages
    if (detected && (detected === this.lang1 || detected === this.lang2)) {
      s.detectedLang = detected;
    }

    // Dynamic anti-echo correction:
    // If activeWinner has targetLang === detected, it would translate to the SAME language the speaker spoke!
    // Correct it immediately by switching to the other session before playback starts!
    if (
      this.activeWinner &&
      detected &&
      detected === this.sessions[this.activeWinner].targetLang
    ) {
      const otherId = this.getOtherId(this.activeWinner);
      this.log.info(`🔄 [TurnArbiter] Anti-echo correction: speaker spoke ${detected} (same as ${this.activeWinner} target). Switching to ${otherId}!`);
      this.activeWinner = null;
      this.electWinner(otherId, 'same-language correction');
      return;
    }

    // If an active turn finished its audio > 350ms ago and the opposite language is now spoken,
    // reset turn so the new speaker is translated without delay.
    if (
      this.activeWinner &&
      Date.now() - this.lastWinnerAudioAt > 350 &&
      detected &&
      detected === this.sessions[this.activeWinner].targetLang
    ) {
      this.endTurn();
    }

    this.tryDecide();
  }

  handleOutputTranscription(sessionId, trans) {
    const s = this.sessions[sessionId];
    if (!s) return;

    this.resetTurnTimeout(1000);

    if (trans.text) s.outputText += (s.outputText ? ' ' : '') + trans.text;
    if (trans.languageCode) s.outputLang = normalizeLang(trans.languageCode);

    const refInput = this.getReferenceInputText(sessionId);
    if (refInput && s.outputText && isTextEcho(refInput, s.outputText)) {
      s.isEcho = true;
      s.buffer = [];
      this.log.debug(`🚫 [TurnArbiter] ${sessionId} marked as echo (input="${refInput}", output="${s.outputText}")`);
    }

    this.tryDecide();
  }

  /**
   * Attempt to elect a winner among sessions that actually have audio buffered.
   * Enforces strict disqualification: never elects a session whose target language
   * matches the spoken input language (preventing same-language echo).
   */
  tryDecide(forceFallback = false) {
    if (this.activeWinner) return;

    const s1 = this.sessions['AI-1'];
    const s2 = this.sessions['AI-2'];
    const hasAudio1 = s1.buffer.length > 0 && !s1.isEcho;
    const hasAudio2 = s2.buffer.length > 0 && !s2.isEcho;

    if (!hasAudio1 && !hasAudio2) return;

    const detectedSpokenLang = this.getInferredSpokenLanguage();
    const refIn1 = this.getReferenceInputText('AI-1');
    const refIn2 = this.getReferenceInputText('AI-2');

    // Rule: AI-1 translates TO lang1. If spoken is lang1, AI-1 is DISQUALIFIED (would echo).
    // Rule: AI-2 translates TO lang2. If spoken is lang2, AI-2 is DISQUALIFIED (would echo).
    const s1Disqualified = (detectedSpokenLang === this.lang1) || s1.isEcho;
    const s2Disqualified = (detectedSpokenLang === this.lang2) || s2.isEcho;

    if (s1Disqualified && !s2Disqualified) {
      s1.buffer = [];
      if (hasAudio2) {
        this.electWinner('AI-2', `spoken=${detectedSpokenLang || 'echo'} (disqualified AI-1)`);
      }
      return;
    }

    if (s2Disqualified && !s1Disqualified) {
      s2.buffer = [];
      if (hasAudio1) {
        this.electWinner('AI-1', `spoken=${detectedSpokenLang || 'echo'} (disqualified AI-2)`);
      }
      return;
    }

    // Verified by detected spoken language:
    // Spoken is lang2 (e.g. Urdu) -> AI-1 translates to lang1 (English)
    if (detectedSpokenLang === this.lang2 && hasAudio1) {
      s2.buffer = [];
      this.electWinner('AI-1', `spoken is ${this.lang2} → translating to ${this.lang1}`);
      return;
    }

    // Spoken is lang1 (e.g. English) -> AI-2 translates to lang2 (Urdu)
    if (detectedSpokenLang === this.lang1 && hasAudio2) {
      s1.buffer = [];
      this.electWinner('AI-2', `spoken is ${this.lang1} → translating to ${this.lang2}`);
      return;
    }

    // Verified by output text difference (non-echo):
    const s1Translating = Boolean(refIn1 && s1.outputText && !isTextEcho(refIn1, s1.outputText));
    const s2Translating = Boolean(refIn2 && s2.outputText && !isTextEcho(refIn2, s2.outputText));

    if (s1Translating && !s2Translating && hasAudio1) {
      s2.buffer = [];
      this.electWinner('AI-1', 'AI-1 verified translating');
      return;
    }
    if (s2Translating && !s1Translating && hasAudio2) {
      s1.buffer = [];
      this.electWinner('AI-2', 'AI-2 verified translating');
      return;
    }

    if (forceFallback) {
      // If one session produced audio and the other didn't (echoTargetLanguage:false suppressed the loser)
      if (hasAudio1 && !hasAudio2 && !s1Disqualified) {
        this.electWinner('AI-1', 'single audio producer (echoTargetLanguage suppressed AI-2)');
        return;
      }
      if (hasAudio2 && !hasAudio1 && !s2Disqualified) {
        this.electWinner('AI-2', 'single audio producer (echoTargetLanguage suppressed AI-1)');
        return;
      }

      // If both have audio: compare buffer volume / disqualifications
      if (hasAudio1 && hasAudio2) {
        if (!s1Disqualified && s2Disqualified) {
          this.electWinner('AI-1', 'AI-2 disqualified');
          return;
        }
        if (!s2Disqualified && s1Disqualified) {
          this.electWinner('AI-2', 'AI-1 disqualified');
          return;
        }
        // Pick session with longer audio buffer (translating session produces full audio stream)
        const pick = s2.buffer.length > s1.buffer.length ? 'AI-2' : 'AI-1';
        this.electWinner(pick, 'buffer volume fallback');
        return;
      }

      const pick = hasAudio1 ? 'AI-1' : 'AI-2';
      this.electWinner(pick, 'fallback timeout');
    }
  }

  electWinner(sessionId, reason = '') {
    if (this.decisionTimer) {
      clearTimeout(this.decisionTimer);
      this.decisionTimer = null;
    }

    // If switching winners mid-turn, purge any audio already queued by the other session
    // so both languages are NEVER played in the same turn!
    if (this.activeWinner && this.activeWinner !== sessionId) {
      if (this.state.gatedPlaybackQueue) {
        this.state.gatedPlaybackQueue = [];
      }
      this.log.info(`🧹 [TurnArbiter] Purged previous winner (${this.activeWinner}) queue before electing ${sessionId}`);
    }

    this.activeWinner = sessionId;
    this.lastWinner = sessionId;
    this.lastWinnerAudioAt = Date.now();

    const winner = this.sessions[sessionId];
    const otherId = this.getOtherId(sessionId);
    const loser = this.sessions[otherId];
    loser.buffer = []; // Permanently discard loser's audio

    this.log.info(`🎯 [TurnArbiter] ${sessionId} ELECTED (${reason}) → translating to ${winner.targetLang}`);

    // Flush buffered audio chunks from the single elected winner
    for (const chunk of winner.buffer) {
      pushAudioToPlayback(this.state, chunk);
    }
    winner.buffer = [];
  }

  handleAudio(sessionId, pcmBuffer) {
    const s = this.sessions[sessionId];
    if (!s) return;

    this.resetTurnTimeout(1200);

    // Check if this session was already identified as echoing
    const refInput = this.getReferenceInputText(sessionId);
    if (s.isEcho || (refInput && s.outputText && isTextEcho(refInput, s.outputText))) {
      s.isEcho = true;
      s.buffer = [];
      // If the other session has buffered audio, elect the other session immediately
      this.tryDecide(true);
      return;
    }

    if (this.activeWinner) {
      if (this.activeWinner === sessionId) {
        this.lastWinnerAudioAt = Date.now();
        pushAudioToPlayback(this.state, pcmBuffer);
      } else {
        // Drop audio from the loser session — keep buffer empty so it can never leak audio
        s.buffer = [];
      }
      return;
    }

    // Buffer audio and evaluate election
    s.buffer.push(pcmBuffer);
    this.tryDecide(false);

    // 450ms decision window allows Gemini language detection and transcription to arrive
    // (Turn-Gated Playback holds audio while user speaks anyway, so this causes zero listener delay)
    if (!this.activeWinner && !this.decisionTimer) {
      this.decisionTimer = setTimeout(() => {
        this.decisionTimer = null;
        this.tryDecide(true);
      }, 450);
    }
  }

  handleTurnComplete(sessionId) {
    if (this.activeWinner && this.activeWinner !== sessionId) {
      // Discard turnComplete from non-elected loser session
      return;
    }
    this.resetTurnTimeout(1200);
  }

  resetTurnTimeout(delayMs = 1200) {
    if (this.turnTimeout) clearTimeout(this.turnTimeout);
    this.turnTimeout = setTimeout(() => {
      // Do not end turn while user is still speaking
      const sinceSpeech = Date.now() - (this.state.lastUserSpeechTime || 0);
      if (sinceSpeech < 1000) {
        this.resetTurnTimeout(1000 - sinceSpeech + 200);
        return;
      }
      this.endTurn();
    }, delayMs);
  }

  endTurn() {
    if (this.decisionTimer) {
      clearTimeout(this.decisionTimer);
      this.decisionTimer = null;
      // Flush any undecided buffered audio before ending turn so nothing is ever lost
      this.tryDecide(true);
    }
    if (this.turnTimeout) {
      clearTimeout(this.turnTimeout);
      this.turnTimeout = null;
    }

    const hadActivity = Boolean(
      this.activeWinner ||
      this.sessions['AI-1'].inputText ||
      this.sessions['AI-2'].inputText ||
      this.sessions['AI-1'].buffer.length ||
      this.sessions['AI-2'].buffer.length
    );

    this.activeWinner = null;
    for (const s of Object.values(this.sessions)) {
      s.buffer = [];
      s.isEcho = false;
      s.inputText = '';
      s.outputText = '';
      s.detectedLang = null;
    }

    if (hadActivity) {
      this.log.debug(`🔄 [TurnArbiter] Turn ended — ready for next utterance`);
    }
  }

  destroy() {
    if (this.decisionTimer) clearTimeout(this.decisionTimer);
    if (this.turnTimeout) clearTimeout(this.turnTimeout);
    this.decisionTimer = null;
    this.turnTimeout = null;
    for (const s of Object.values(this.sessions)) {
      s.buffer = [];
    }
  }
}

// ==============================
// Gemini Live Translate session (direct connection)
// ==============================

/**
 * Helper to construct and connect a single Live Translate session.
 * For bidirectional translation, echoTargetLanguage is set to false and the TurnArbiter
 * prevents overlapping audio output.
 */
async function createSessionInstance(state, targetLangCode, sessionLabel, isBidirectional) {
  const log = getLogger(state.guildId);
  const genAI = getGenAIClient();

  const config = {
    responseModalities: ['AUDIO'],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };

  if (isBidirectional) {
    config.systemInstruction = {
      parts: [{ text: buildBidirectionalSystemInstruction(state.sourceLanguage, state.targetLanguage) }],
    };
  } else {
    config.translationConfig = {
      targetLanguageCode: toBcp47(targetLangCode),
    };
  }

  let sessionRef = null;
  const session = await genAI.live.connect({
    model: state.modelId || LIVE_TRANSLATE_4_MODEL_ID,
    config,
    callbacks: {
      onopen: () => {
        log.success(
          isBidirectional
            ? `✅ Gemini Live Translate session [${sessionLabel}] connected ↔ ${state.sourceLanguage} ⇄ ${state.targetLanguage} (single-session systemInstruction)`
            : `✅ Gemini Live Translate session [${sessionLabel}] connected → output: ${targetLangCode}`
        );
      },
      onmessage: (message) => {
        try {
          if (sessionRef?._closedIntentionally) return;

          if (message?.serverContent?.inputTranscription && state.arbiter) {
            state.arbiter.handleInputTranscription(sessionLabel, message.serverContent.inputTranscription);
          }
          if (message?.serverContent?.outputTranscription && state.arbiter) {
            state.arbiter.handleOutputTranscription(sessionLabel, message.serverContent.outputTranscription);
          }

          // Translated audio arrives as modelTurn inline PCM @ 24kHz
          const modelTurn = message?.serverContent?.modelTurn;
          if (modelTurn?.parts) {
            for (const part of modelTurn.parts) {
              if (part.inlineData?.mimeType?.startsWith('audio/') && part.inlineData?.data) {
                const pcmData = Buffer.from(part.inlineData.data, 'base64');
                if (isSilentPcmChunk(pcmData)) {
                  continue;
                }
                if (state.arbiter) {
                  state.arbiter.handleAudio(sessionLabel, pcmData);
                } else {
                  pushAudioToPlayback(state, pcmData);
                }
              }
            }
          }

          // turnComplete marks end of a translated segment
          if (message?.serverContent?.turnComplete) {
            if (state.arbiter) {
              state.arbiter.handleTurnComplete(sessionLabel);
            } else {
              flushStreamingBuffer(state);
            }
          }
        } catch (err) {
          log.error(`❌ Error processing Live Translate message [${sessionLabel}]: ${err.message}`);
        }
      },
      onerror: (error) => {
        if (sessionRef?._closedIntentionally) return;
        log.error(`❌ Live Translate WS error [${sessionLabel}]: ${error?.message || JSON.stringify(error)}`);
        if (state.isRunning && !state.isReconnecting) {
          state.isReconnecting = true;
          reconnectTranslateSession(state).catch(() => {});
        }
      },
      onclose: (event) => {
        if (sessionRef?._closedIntentionally) return;
        const code = event?.code;
        log.warn(`🔌 Live Translate WS closed [${sessionLabel}] (code: ${code || 'unknown'}${event?.reason ? ` — ${event.reason}` : ''})`);
        if (!state.isRunning || state.isReconnecting) return;
        if (code === 1007) {
          log.error(`❌ Live Translate rejected the setup payload (1007) [${sessionLabel}]. Not retrying — this needs a code/config fix.`);
          if (event?.reason) log.error(`   ↳ Gemini reason: ${event.reason}`);
          stopTranslation(state.guildId, state.client).catch(() => {});
          return;
        }
        state.isReconnecting = true;
        reconnectTranslateSession(state).catch(() => {});
      },
    },
  });

  sessionRef = session;
  return session;
}

/**
 * Connect to gemini-3.5-live-translate-preview.
 * Supports both single-session mode and dual-session bidirectional auto-switch.
 */
async function connectTranslateSession(state) {
  const log = getLogger(state.guildId);
  const isBidirectional = Boolean(state.sourceLanguage && state.sourceLanguage !== 'auto' && state.sourceLanguage !== state.targetLanguage);
  const activeModel = state.modelId || LIVE_TRANSLATE_4_MODEL_ID;

  log.info(`🔌 Opening DIRECT Gemini Live Translate ${isBidirectional ? 'single-session bidirectional' : 'session'} (${activeModel})...`);

  // Close existing sessions and destroy any prior arbiter if reconnecting
  if (state.arbiter) {
    try { state.arbiter.destroy(); } catch (e) { /* ignore */ }
    state.arbiter = null;
  }
  if (state.sessions && state.sessions.length > 0) {
    for (const s of state.sessions) {
      if (s) s._closedIntentionally = true;
      try { s?.close(); } catch (e) { /* ignore */ }
    }
    state.sessions = [];
  }

  state.arbiter = null;
  const session1 = await createSessionInstance(state, state.targetLanguage, 'AI-1', isBidirectional);
  state.session = session1;
  state.session1 = session1;
  state.session2 = null;
  state.sessions = [session1];

  if (isBidirectional) {
    log.success(`✅ Live Translate single-session bidirectional established ↔ ${state.sourceLanguage} ⇄ ${state.targetLanguage} (auto-detected by model)`);
  } else {
    log.success(`✅ Live Translate session established → output: ${state.targetLanguage} (source auto-detected by model)`);
  }
  state.isReconnecting = false;
  return session1;
}

async function reconnectTranslateSession(state) {
  const log = getLogger(state.guildId);
  for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
    const delay = Math.min(8000, RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt - 1));
    log.info(`🔄 Live Translate reconnect attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS} in ${delay}ms...`);
    await new Promise((r) => setTimeout(r, Math.max(1, delay)));
    if (!state.isRunning) {
      state.isReconnecting = false;
      return;
    }
    try {
      await connectTranslateSession(state);
      log.success(`✅ Live Translate reconnected on attempt ${attempt}`);
      state.isReconnecting = false;
      return;
    } catch (err) {
      log.error(`❌ Live Translate reconnect attempt ${attempt} failed: ${err.message}`);
    }
  }
  log.error(`❌ Live Translate reconnect failed after ${MAX_RECONNECT_ATTEMPTS} attempts`);
  state.isReconnecting = false;
}

/**
 * Send one 16kHz PCM block straight to all active sessions.
 * In bidirectional mode, audio is broadcasted to both Session 1 and Session 2.
 */
function sendAudioToSession(state, pcm16Buffer) {
  if (!state.isRunning || state.isReconnecting || pcm16Buffer.length === 0) return;
  const sessions = state.sessions || (state.session ? [state.session] : []);
  if (sessions.length === 0) return;

  const payload = {
    audio: {
      data: pcm16Buffer.toString('base64'),
      mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}`,
    },
  };

  let anySent = false;
  for (const session of sessions) {
    if (session && !session._closedIntentionally) {
      try {
        session.sendRealtimeInput(payload);
        anySent = true;
      } catch (error) {
        getLogger(state.guildId).error(`❌ Live Translate send error: ${error.message}`);
        if (state.isRunning && !state.isReconnecting) {
          state.isReconnecting = true;
          reconnectTranslateSession(state).catch(() => {});
        }
      }
    }
  }
  if (anySent) {
    state.totalAudioSent += pcm16Buffer.length;
    state.lastGeminiHeartbeatTime = Date.now();
  }
}

// ==============================
// Per-user continuous input streams + Silence Pacer
// ==============================

/**
 * Input pacer that:
 *   1. Flushes any leftover partial speech (< 500ms) in a user's accumulator when they stop talking.
 *   2. Streams 3.0s of 500ms silence frames after speech ends so Gemini's server-side VAD
 *      immediately detects end-of-utterance and outputs the translation without stalling.
 *   3. Sends a periodic 500ms silence heartbeat every 4s during idle periods so the Gemini
 *      WebSocket stream clock never goes cold.
 */
function startInputPacer(state) {
  if (state.inputPacerInterval) clearInterval(state.inputPacerInterval);

  state.inputPacerInterval = setInterval(() => {
    if (!state.isRunning || state.isReconnecting) return;
    const now = Date.now();

    // 1. Flush any partial audio remaining in user accumulators when they stop speaking (> 100ms gap)
    for (const info of state.activeStreams.values()) {
      if (info.accumulator && info.accumulator.length > 0 && now - (info.lastDataTime || 0) >= 100) {
        const rem = info.accumulator;
        info.accumulator = Buffer.alloc(0);
        const padBytes = Math.max(0, ACCUMULATE_BYTES_48K - rem.length);
        const block = padBytes > 0 ? Buffer.concat([rem, Buffer.alloc(padBytes)]) : rem.subarray(0, ACCUMULATE_BYTES_48K);
        const pcm16 = downsample48kTo16kMono(block);
        if (pcm16.length > 0) sendAudioToSession(state, pcm16);
      }
    }

    // 2. If no user has spoken in the last 100ms, stream trailing silence or periodic heartbeat
    const sinceLastSpeech = now - (state.lastUserSpeechTime || 0);
    if (sinceLastSpeech >= 100) {
      const sinceLastSilenceSend = now - (state.lastSilenceSendTime || 0);
      if (sinceLastSpeech <= SILENCE_TAIL_STREAM_MS) {
        // Stream continuous 500ms silence chunks at 500ms intervals
        if (sinceLastSilenceSend >= SEND_CHUNK_MS) {
          state.lastSilenceSendTime = now;
          sendAudioToSession(state, SILENCE_CHUNK_16K);
        }
      } else if (now - (state.lastGeminiHeartbeatTime || 0) >= GEMINI_WS_HEARTBEAT_MS) {
        // Keep-alive silence frame during quiet periods
        state.lastSilenceSendTime = now;
        sendAudioToSession(state, SILENCE_CHUNK_16K);
      }
    }

    // 3. Release any turn-gated playback if speaker has paused >= SPEAKER_PAUSE_THRESHOLD_MS
    if (state.gatedPlaybackQueue && state.gatedPlaybackQueue.length > 0) {
      if (now - (state.lastUserSpeechTime || 0) >= SPEAKER_PAUSE_THRESHOLD_MS) {
        flushGatedPlayback(state);
      }
    }
  }, 100);
}

/**
 * Subscribe to one user and stream their mic CONTINUOUSLY to Gemini.
 * EndBehaviorType.Manual keeps the stream open — the model handles
 * speech/noise segmentation itself (no VAD, no silence flush).
 */
async function setupUserStream(state, userId) {
  const log = getLogger(state.guildId);
  const receiver = state.connection?.receiver;
  if (!receiver || !state.isRunning) return;
  if (state.activeStreams.has(userId)) return;

  // Never listen to bots (including ourselves) — prevents feedback loops
  try {
    if (state.client.user?.id === userId) return;
    const member = state.client.guilds.cache.get(state.guildId)?.channels?.cache
      .get(state.voiceChannelId)?.members?.get(userId);
    if (member?.user?.bot) return;
    if (!member) {
      const user = await state.client.users.fetch(userId).catch(() => null);
      if (!user || user.bot) return;
    }
  } catch (e) { /* proceed — treat as human */ }

  const username = state.client.users.cache.get(userId)?.username || userId;
  const audioStream = receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.Manual },
  });
  const decoder = createOpusDecoder();
  const pcmStream = audioStream.pipe(decoder);

  const info = { audioStream, decoder, username, accumulator: Buffer.alloc(0), lastDataTime: 0 };
  state.activeStreams.set(userId, info);
  log.info(`🎧 [Live Translate] streaming ${username}'s mic continuously (no VAD — model handles it)`);

  pcmStream.on('data', (chunk) => {
    if (!state.isRunning || state.isPaused) {
      info.accumulator = Buffer.alloc(0);
      return;
    }
    const now = Date.now();
    state.lastActivityTime = now;
    state.lastUserSpeechTime = now;
    info.lastDataTime = now;
    info.accumulator = Buffer.concat([info.accumulator, chunk]);

    // Emit fixed 100ms blocks (per Google docs) — downsample with gain then send direct
    while (info.accumulator.length >= ACCUMULATE_BYTES_48K) {
      const block = info.accumulator.subarray(0, ACCUMULATE_BYTES_48K);
      info.accumulator = info.accumulator.subarray(ACCUMULATE_BYTES_48K);
      const pcm16 = downsample48kTo16kMono(block);
      if (pcm16.length > 0) sendAudioToSession(state, pcm16);
    }
  });

  const handleError = (err) => {
    if (err?.message?.includes('DAVE') || err?.message?.includes('decrypt')) return;
    log.warn(`⚠️ [Live Translate] stream error for ${username}: ${err.message}`);
    teardownUserStream(state, userId);
  };
  audioStream.on('error', handleError);
  decoder.on('error', handleError);
  pcmStream.on('error', handleError);
  pcmStream.on('end', () => teardownUserStream(state, userId));
}

function teardownUserStream(state, userId) {
  const info = state.activeStreams.get(userId);
  if (!info) return;
  try { info.decoder?.destroy?.(); } catch (e) { /* ignore */ }
  try { info.audioStream?.destroy?.(); } catch (e) { /* ignore */ }
  state.activeStreams.delete(userId);
}

/** Subscribe to everyone currently in the channel; drop users who left. */
function ensureChannelSubscriptions(state) {
  if (!state.isRunning) return;
  try {
    const channel = state.client.guilds.cache.get(state.guildId)?.channels?.cache.get(state.voiceChannelId);
    if (!channel || channel.type !== 2) return;
    for (const [userId, member] of channel.members) {
      if (!member.user.bot && !state.activeStreams.has(userId)) {
        setupUserStream(state, userId);
      }
    }
    for (const userId of state.activeStreams.keys()) {
      if (!channel.members.has(userId)) teardownUserStream(state, userId);
    }
  } catch (e) { /* ignore sweep errors */ }
}

// ==============================
// Public API — start / stop / status
// ==============================

/**
 * Start direct live translation for a guild.
 * Same signature as voiceCallTranslationService.startTranslation so the
 * existing entry points (/call, auto-join, dashboard) route here unchanged.
 */
async function startTranslation(guildId, voiceChannelId, sourceLanguage, targetLanguage, modelId, client, voiceName, remainingMinutes = null) {
  const log = getLogger(guildId);

  if (startLocks.has(guildId)) {
    return { success: false, error: 'Translation is already starting for this guild. Please wait a moment and try again.' };
  }
  if (activeSessions.has(guildId)) {
    return { success: false, error: 'Translation already active for this guild' };
  }
  if (!GEMINI_API_KEY) {
    log.error('Gemini API key not configured');
    return { success: false, error: 'Gemini API key not configured. Set GEMINI_API_KEY in .env' };
  }

  startLocks.set(guildId, true);
  let connection = null;
  let state = null;
  try {
    // Verify server has active premium (isExempt and not expired)
    const serverDoc = await Server.findOne({ serverId: guildId }).lean();
    const isExempt = serverDoc?.monetization?.isExempt === true;
    const isExpired = serverDoc?.monetization?.exemptUntil && new Date(serverDoc.monetization.exemptUntil).getTime() < Date.now();
    const isPremium = isExempt && !isExpired;

    let effectiveRemainingMinutes = null;
    if (!isPremium) {
      const vctDoc = await VoiceCallTranslation.findOne({ guildId }).lean();
      const quota = await ensureResetIfExpired(guildId, vctDoc);
      if (quota.remainingMinutes <= 0) {
        const resetLabel = quota.resetAt ? quota.resetAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'next cycle';
        log.warn(`🚫 Live Translate blocked: Server ${guildId} reached free ${FREE_MONTHLY_LIMIT_MINUTES}-min/30-day limit (resets ${resetLabel})`);
        return {
          success: false,
          error: `Free server limit (${FREE_MONTHLY_LIMIT_MINUTES} min / 30 days) reached. Resets on ${resetLabel}, or upgrade to Premium for unlimited voice translation.`
        };
      }
      effectiveRemainingMinutes = remainingMinutes !== null ? Math.min(remainingMinutes, quota.remainingMinutes) : quota.remainingMinutes;
      log.info(`⏱️ Free server quota: ${effectiveRemainingMinutes}/${FREE_MONTHLY_LIMIT_MINUTES} min remaining this 30-day cycle`);
    }

    const guild = await client.guilds.fetch(guildId);
    if (!guild) return { success: false, error: 'Guild not found' };

    const voiceChannel = guild.channels.cache.get(voiceChannelId);
    if (!voiceChannel || voiceChannel.type !== 2) {
      return { success: false, error: 'Voice channel not found or invalid' };
    }

    const isBidi = Boolean(sourceLanguage && sourceLanguage !== 'auto' && sourceLanguage !== targetLanguage);
    log.info(`🎤 Starting LIVE TRANSLATE (direct stream) in "${voiceChannel.name}"...`);
    if (isBidi) {
      log.info(`🌐 Bidirectional Auto-Detect: ${sourceLanguage} ⇄ ${targetLanguage} (single session via systemInstruction)`);
    } else {
      log.info(`🌐 Output language: ${targetLanguage} — source auto-detected by the model (no VAD, no instructions)`);
    }

    // ---- Discord voice connection ----
    connection = joinVoiceChannel({
      channelId: voiceChannelId,
      guildId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (e) {
      log.error(`❌ Voice connection failed: ${e.message}`);
      try { connection.destroy(); } catch (d) { /* ignore */ }
      return { success: false, error: `Voice connection failed: ${e.message}` };
    }
    log.success('✅ Voice connection established');

    const resolvedModelId = LIVE_TRANSLATE_MODEL_IDS.has(modelId) ? modelId : LIVE_TRANSLATE_4_MODEL_ID;
    state = {
      guildId,
      voiceChannelId,
      sourceLanguage: sourceLanguage || 'auto',
      targetLanguage,
      modelId: resolvedModelId,
      client,
      connection,
      audioPlayer: createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } }),
      session: null,
      session1: null,
      session2: null,
      sessions: [],
      arbiter: null,
      isRunning: true,
      isPaused: false,
      isReconnecting: false,
      startTime: Date.now(),
      lastActivityTime: Date.now(),
      lastUserSpeechTime: 0,
      lastGeminiHeartbeatTime: Date.now(),
      lastAudioChunkAt: 0,
      lastUpsampleSample: 0,
      playbackStream: null,
      playbackMonitorInterval: null,
      inputPacerInterval: null,
      gatedPlaybackQueue: [],
      gatedPlaybackTimer: null,
      activeStreams: new Map(),
      translatedChunks: [],
      translatedChunksSize: 0,
      streamingBuffer: Buffer.alloc(0),
      totalAudioSent: 0,
      totalAudioReceived: 0,
      remainingMinutes: effectiveRemainingMinutes,
      sessionTimeout: null,
      keepAliveInterval: null,
      freeUsageAutoStopTimer: null,
      sweepInterval: null,
      voiceStateHandler: null,
    };

    connection.subscribe(state.audioPlayer);

    state.audioPlayer.on('error', (err) => {
      log.error(`❌ Audio player error: ${err.message}`);
    });

    // ---- Direct Gemini session ----
    await connectTranslateSession(state);

    // ---- Continuous mic capture + 100ms silence pacer ----
    ensureChannelSubscriptions(state);
    startInputPacer(state);
    state.sweepInterval = setInterval(() => ensureChannelSubscriptions(state), 8000);

    // ---- Periodic Premium Check (stops immediately if premium expires/revoked) ----
    state.premiumCheckInterval = setInterval(async () => {
      if (!state.isRunning) return;
      try {
        const serverDoc = await Server.findOne({ serverId: guildId }).lean();
        const isExempt = serverDoc?.monetization?.isExempt === true;
        const isExpired = serverDoc?.monetization?.exemptUntil && new Date(serverDoc.monetization.exemptUntil).getTime() < Date.now();
        if (!isExempt || isExpired) {
          log.warn(`👑 Premium expired or revoked during Live Translate for server ${guildId} — stopping session`);
          const channel = client.guilds.cache.get(guildId)?.channels.cache.get(voiceChannelId);
          if (channel) {
            const expiredEmbed = new EmbedBuilder()
              .setColor(0xF59E0B)
              .setTitle('👑 Voice Translation Stopped: Premium Required')
              .setDescription(
                'Live Translate has been stopped because this server is no longer on an active Premium plan.\n\n' +
                `To continue using real-time voice translation, please renew your Premium subscription on [Gumroad](${process.env.GUMROAD_URL || 'https://brevios.gumroad.com/l/airtranslator'}).`
              )
              .setTimestamp();
            try { await channel.send({ embeds: [expiredEmbed] }); } catch (e) { /* ignore */ }
          }
          await stopTranslation(guildId, client);
        }
      } catch (e) { /* ignore monitor errors */ }
    }, 60000);

    const voiceStateHandler = (oldState, newState) => {
      if (oldState.guild.id !== guildId && newState.guild.id !== guildId) return;
      if (newState.channelId === voiceChannelId && oldState.channelId !== voiceChannelId && !newState.member?.user?.bot) {
        setupUserStream(state, newState.id);
      }
      if (oldState.channelId === voiceChannelId && newState.channelId !== voiceChannelId) {
        teardownUserStream(state, oldState.id);
      }
    };
    client.on('voiceStateUpdate', voiceStateHandler);
    state.voiceStateHandler = voiceStateHandler;

    // ---- Keep-alive silence (keeps Discord connection warm) ----
    const silenceFrame = Buffer.alloc(960 * 2 * 2);
    state.keepAliveInterval = setInterval(() => {
      if (!state.isRunning || !state.connection) return;
      if (state.audioPlayer.state.status === AudioPlayerStatus.Idle && !state.playbackStream) {
        try {
          state.audioPlayer.play(createAudioResource(Readable.from([silenceFrame]), { inputType: StreamType.Raw }));
        } catch (e) { /* ignore */ }
      }
    }, KEEP_ALIVE_INTERVAL_MS);

    // ---- 6h session cap ----
    state.sessionTimeout = setTimeout(async () => {
      log.warn('⏰ Live Translate session timeout (6h) — stopping');
      await stopTranslation(guildId, client);
    }, SESSION_MAX_DURATION_MS);

    // ---- Free monthly limit auto-stop ----
    if (effectiveRemainingMinutes !== null && effectiveRemainingMinutes > 0) {
      state.freeUsageAutoStopTimer = setTimeout(async () => {
        log.warn(`⏰ Free usage limit reached (${effectiveRemainingMinutes} min) — auto-stopping Live Translate`);
        try {
          const ch = client?.guilds?.cache?.get(guildId)?.channels?.cache?.get(state.voiceChannelId);
          if (ch?.isTextBased?.()) {
            await ch.send({
              content: `⏰ **Free Monthly Limit Reached (${FREE_MONTHLY_LIMIT_MINUTES} min / 30 days)** — Voice Call Translation has been stopped. Upgrade to Premium at https://airtranslator.brevios.com/dashboard/premium for unlimited access.`
            }).catch(() => {});
          }
        } catch (_) {}
        await stopTranslation(guildId, client);
      }, effectiveRemainingMinutes * 60 * 1000);
    }

    // ---- Voice connection recovery ----
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      log.warn('⚠️ Voice disconnected — trying to recover...');
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Ready, 30_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
        ensureChannelSubscriptions(state);
      } catch (e) {
        if (state.isRunning) await stopTranslation(guildId, client);
      }
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      activeSessions.delete(guildId);
    });
    connection.on('error', (err) => log.error(`❌ Voice connection error: ${err.message}`));

    activeSessions.set(guildId, state);

    // ---- DB mirror ----
    await VoiceCallTranslation.findOneAndUpdate(
      { guildId },
      { isActive: true, lastStartedAt: new Date(), enabled: true },
      { upsert: true }
    );

    log.success('✅ Live Translate (direct) started successfully');
    return { success: true, message: 'Live translation started (gemini-3.5-live-translate-preview — direct stream)' };
  } catch (error) {
    log.error(`Failed to start Live Translate: ${error.message}`);
    activeSessions.delete(guildId);
    // Tear down anything partially created before the failure
    if (state) {
      state.isRunning = false;
      if (state.inputPacerInterval) clearInterval(state.inputPacerInterval);
      stopContinuousPlaybackStream(state);
      for (const userId of state.activeStreams.keys()) teardownUserStream(state, userId);
      if (state.arbiter) {
        try { state.arbiter.destroy(); } catch (e) { /* ignore */ }
        state.arbiter = null;
      }
      if (state.sessions && state.sessions.length > 0) {
        for (const s of state.sessions) {
          if (s) s._closedIntentionally = true;
          try { s?.close(); } catch (e) { /* ignore */ }
        }
      }
      if (state.session) state.session._closedIntentionally = true;
      try { state.session?.close(); } catch (e) { /* ignore */ }
      try { state.audioPlayer?.stop(); } catch (e) { /* ignore */ }
      if (state.sweepInterval) clearInterval(state.sweepInterval);
      if (state.keepAliveInterval) clearInterval(state.keepAliveInterval);
      if (state.sessionTimeout) clearTimeout(state.sessionTimeout);
      if (state.freeUsageAutoStopTimer) clearTimeout(state.freeUsageAutoStopTimer);
      if (state.voiceStateHandler && client) client.removeListener('voiceStateUpdate', state.voiceStateHandler);
    }
    try { connection?.destroy(); } catch (e) { /* ignore */ }
    return { success: false, error: error.message };
  } finally {
    startLocks.delete(guildId);
  }
}

/** Record daily usage for free servers (same DB fields as the other models) */
async function recordDailyUsage(guildId, elapsedMinutes) {
  try {
    const now = new Date();
    const today = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
    await VoiceCallTranslation.findOneAndUpdate(
      { guildId },
      [
        {
          $set: {
            dailyUsageDate: { $cond: { if: { $ne: ['$dailyUsageDate', today] }, then: today, else: '$dailyUsageDate' } },
            dailyMinutesUsed: {
              $cond: {
                if: { $ne: ['$dailyUsageDate', today] },
                then: elapsedMinutes,
                else: { $add: ['$dailyMinutesUsed', elapsedMinutes] },
              },
            },
          },
        },
      ],
      { new: true }
    );
  } catch (e) {
    console.error('Failed to record daily VCT usage (live translate):', e);
  }
}

/**
 * Stop live translation for a guild.
 */
async function stopTranslation(guildId, client) {
  const log = getLogger(guildId);
  try {
    const state = activeSessions.get(guildId);
    if (!state) {
      log.warn('⚠️ No active Live Translate session to stop');
      return { success: false, error: 'No active translation' };
    }

    const elapsedMinutes = state.startTime ? Math.max(1, Math.ceil((Date.now() - state.startTime) / 60000)) : 0;
    log.info(`🛑 Stopping Live Translate (uptime ${elapsedMinutes} min, sent ${(state.totalAudioSent / 1024).toFixed(0)} KB, received ${(state.totalAudioReceived / 1024).toFixed(0)} KB)`);

    state.isRunning = false;
    activeSessions.delete(guildId);

    if (state.inputPacerInterval) clearInterval(state.inputPacerInterval);
    stopContinuousPlaybackStream(state);
    if (state.sessionTimeout) clearTimeout(state.sessionTimeout);
    if (state.keepAliveInterval) clearInterval(state.keepAliveInterval);
    if (state.freeUsageAutoStopTimer) clearTimeout(state.freeUsageAutoStopTimer);
    if (state.sweepInterval) clearInterval(state.sweepInterval);
    if (state.premiumCheckInterval) clearInterval(state.premiumCheckInterval);
    if (state.voiceStateHandler && (client || state.client)) {
      (client || state.client).removeListener('voiceStateUpdate', state.voiceStateHandler);
    }

    for (const userId of state.activeStreams.keys()) teardownUserStream(state, userId);

    try { state.audioPlayer?.stop(); } catch (e) { /* ignore */ }
    try { state.connection?.destroy(); } catch (e) { /* ignore */ }
    if (state.sessions && state.sessions.length > 0) {
      for (const s of state.sessions) {
        if (s) s._closedIntentionally = true;
        try { s?.close(); } catch (e) { /* ignore */ }
      }
    }
    if (state.session) state.session._closedIntentionally = true;
    try { state.session?.close(); } catch (e) { /* ignore */ }
    if (state.arbiter) {
      try { state.arbiter.destroy(); } catch (e) { /* ignore */ }
      state.arbiter = null;
    }
    state.sessions = [];
    state.session = null;
    state.session1 = null;
    state.session2 = null;

    state.translatedChunks = [];
    state.translatedChunksSize = 0;
    state.streamingBuffer = Buffer.alloc(0);

    if (state.remainingMinutes !== null) await recordMonthlyUsage(guildId, elapsedMinutes);

    await VoiceCallTranslation.findOneAndUpdate(
      { guildId },
      { isActive: false, lastStoppedAt: new Date() }
    );

    log.success('✅ Live Translate stopped');
    return { success: true, message: 'Voice translation stopped', elapsedMinutes };
  } catch (error) {
    log.error(`❌ Error stopping Live Translate: ${error.message}`);
    activeSessions.delete(guildId);
    return { success: false, error: error.message };
  }
}

async function setPaused(guildId, paused, client = null) {
  const state = activeSessions.get(guildId);
  if (!state) return { success: false, error: 'No active session' };
  const log = getLogger(guildId);
  const nextPaused = Boolean(paused);
  state.isPaused = nextPaused;

  if (nextPaused) {
    state.gatedPlaybackQueue = [];
    state.translatedChunks = [];
    state.translatedChunksSize = 0;
    state.streamingBuffer = Buffer.alloc(0);
    for (const info of state.activeStreams.values()) {
      info.accumulator = Buffer.alloc(0);
    }
    try { state.audioPlayer?.stop(true); } catch (e) { /* ignore */ }
  }

  const activeClient = client || state.client;
  try {
    const guild = activeClient?.guilds?.cache?.get(guildId) || await activeClient?.guilds?.fetch(guildId).catch(() => null);
    if (guild?.members?.me?.voice) {
      await guild.members.me.voice.setDeaf(nextPaused, 'Voice translation paused/resumed');
    }
  } catch (e) {
    log.warn(`⚠️ [Live Translate] Server deafen failed (${e.message}), falling back to selfDeaf`);
    try {
      state.connection?.rejoin({
        channelId: state.voiceChannelId,
        selfDeaf: nextPaused,
        selfMute: false,
      });
    } catch (rejoinErr) { /* ignore */ }
  }

  log.info(nextPaused ? '⏸️ [Live Translate] Translation paused (bot deafened)' : '▶️ [Live Translate] Translation resumed');
  return { success: true, isPaused: nextPaused };
}

function isPaused(guildId) {
  return Boolean(activeSessions.get(guildId)?.isPaused);
}

function isTranslationActive(guildId) {
  return activeSessions.has(guildId);
}

function isConnectionHealthy(guildId) {
  const state = activeSessions.get(guildId);
  if (!state) return false;
  const status = state.connection?.state?.status;
  return status === VoiceConnectionStatus.Ready || status === VoiceConnectionStatus.Connecting;
}

function getTranslationStatus(guildId) {
  const state = activeSessions.get(guildId);
  if (!state) return { active: false };
  return {
    active: true,
    voiceChannelId: state.voiceChannelId,
    sourceLanguage: state.sourceLanguage,
    targetLanguage: state.targetLanguage,
    modelId: state.modelId,
    isPaused: Boolean(state.isPaused),
    voiceName: null, // model replicates the speaker's voice
    lastActivity: state.lastActivityTime,
    uptime: Date.now() - (state.startTime || Date.now()),
  };
}

function getActiveCount() {
  return activeSessions.size;
}

async function cleanupAll() {
  for (const guildId of Array.from(activeSessions.keys())) {
    try { await stopTranslation(guildId); } catch (e) { /* ignore */ }
  }
}

module.exports = {
  LIVE_TRANSLATE_4_MODEL_ID,
  LIVE_TRANSLATE_MODEL_ID,
  LIVE_TRANSLATE_MODEL_IDS,
  startTranslation,
  stopTranslation,
  setPaused,
  isPaused,
  isTranslationActive,
  isConnectionHealthy,
  getTranslationStatus,
  getActiveCount,
  cleanupAll,
};
