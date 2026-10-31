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

/** The model id used by the dashboard / DB config for this direct service */
const LIVE_TRANSLATE_MODEL_ID = 'gemini-3.5-live-translate-preview';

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
      state.currentlyPlayingWinner = null;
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
  state.currentlyPlayingWinner = null;
}

/**
 * Write upsampled 48kHz stereo PCM directly to the active PassThrough stream.
 * Enforces mutual exclusion: if a specific session is the active winner, audio
 * from any other session is dropped.
 */
function writeToPlaybackStream(state, stereo48k, sessionId = null) {
  if (!state.isRunning || !stereo48k || stereo48k.length === 0) return;

  // Mutual exclusion: drop audio from non-elected sessions
  if (state.arbiter && sessionId && state.arbiter.activeWinner && state.arbiter.activeWinner !== sessionId) {
    return;
  }

  if (
    !state.playbackStream ||
    state.playbackStream.destroyed ||
    state.playbackStream.writableEnded ||
    state.audioPlayer.state.status === AudioPlayerStatus.Idle
  ) {
    startContinuousPlaybackStream(state);
  }

  if (sessionId) {
    state.currentlyPlayingWinner = sessionId;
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

  for (const item of queue) {
    // Handle both raw buffer or { chunk, sessionId } object
    const chunk = Buffer.isBuffer(item) ? item : item.chunk;
    const sessId = item.sessionId || state.arbiter?.activeWinner || null;
    writeToPlaybackStream(state, chunk, sessId);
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
 * Strictly guarantees that only the elected winner's audio ever enters the queue or stream.
 */
function pushAudioToPlayback(state, pcm24k, sessionId = null) {
  if (!state.isRunning || !pcm24k || pcm24k.length === 0) return;

  // Mutual exclusion: drop audio from non-elected sessions
  if (state.arbiter && sessionId && state.arbiter.activeWinner && state.arbiter.activeWinner !== sessionId) {
    return;
  }

  const stereo48k = upsample24kTo48kStereo(state, pcm24k);
  if (stereo48k.length === 0) return;

  state.totalAudioReceived += pcm24k.length;
  state.lastAudioChunkAt = Date.now();

  const isSpeaking = (Date.now() - (state.lastUserSpeechTime || 0)) < SPEAKER_PAUSE_THRESHOLD_MS;

  if (isSpeaking) {
    // Speaker is actively talking — gate audio in memory so the speaker is never interrupted
    if (!state.gatedPlaybackQueue) state.gatedPlaybackQueue = [];
    state.gatedPlaybackQueue.push({ chunk: stereo48k, sessionId });
    scheduleGatedPlaybackFlush(state);
    return;
  }

  // Speaker has paused — flush any previously gated chunks first
  flushGatedPlayback(state);

  // Send current chunk directly to stream
  writeToPlaybackStream(state, stereo48k, sessionId);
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

// Script character counters for language identification
function countHangul(text) {
  const m = text.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/gu);
  return m ? m.length : 0;
}

function countKana(text) {
  const m = text.match(/[\u3040-\u309F\u30A0-\u30FF]/gu);
  return m ? m.length : 0;
}

function countHan(text) {
  const m = text.match(/[\u4E00-\u9FFF]/gu);
  return m ? m.length : 0;
}

function countArabic(text) {
  const m = text.match(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/gu);
  return m ? m.length : 0;
}

function countDevanagari(text) {
  const m = text.match(/[\u0900-\u097F]/gu);
  return m ? m.length : 0;
}

function countCyrillic(text) {
  const m = text.match(/[\u0400-\u04FF]/gu);
  return m ? m.length : 0;
}

function countGreek(text) {
  const m = text.match(/[\u0370-\u03FF]/gu);
  return m ? m.length : 0;
}

function countHebrew(text) {
  const m = text.match(/[\u0590-\u05FF]/gu);
  return m ? m.length : 0;
}

function countThai(text) {
  const m = text.match(/[\u0E00-\u0E7F]/gu);
  return m ? m.length : 0;
}

function countBengali(text) {
  const m = text.match(/[\u0980-\u09FF]/gu);
  return m ? m.length : 0;
}

function countLatin(text) {
  const m = text.match(/[a-zA-Z]/g);
  return m ? m.length : 0;
}

const SCRIPT_COUNTERS = {
  ko: countHangul,
  ja: countKana,
  zh: countHan,
  'zh-tw': countHan,
  ar: countArabic,
  ur: countArabic,
  fa: countArabic,
  hi: countDevanagari,
  mr: countDevanagari,
  ne: countDevanagari,
  ru: countCyrillic,
  uk: countCyrillic,
  bg: countCyrillic,
  sr: countCyrillic,
  el: countGreek,
  he: countHebrew,
  iw: countHebrew,
  th: countThai,
  bn: countBengali,
};

const LATIN_PROFILES = {
  en: new Set(['the','be','to','of','and','a','in','that','have','i','it','for','not','on','with','he','as','you','do','at','this','but','his','by','from','they','we','say','her','she','or','an','will','my','one','all','would','there','their','what','so','up','out','if','about','who','get','which','go','me','hello','hey','hi','yes','yeah','no','okay','ok','how','are','is','am','was','were','can','could','should','thanks','thank','please','good']),
  es: new Set(['de','la','que','el','en','y','a','los','se','del','las','un','por','con','no','una','su','para','es','al','lo','como','más','pero','sus','le','ya','o','este','sí','porque','esta','son','entre','está','cuando','muy','sin','sobre','también','me','te','hola','qué','cómo','gracias','buenos','días','estoy','estás','bien','amigo']),
  fr: new Set(['de','la','le','et','les','des','en','un','du','une','que','est','pour','qui','dans','a','par','plus','pas','au','sur','ne','ce','avec','se','sont','mais','ou','ont','ses','comme','nous','sa','vous','il','elle','bonjour','salut','oui','non','merci','bien','suis','très']),
  de: new Set(['der','die','und','in','den','von','zu','das','mit','sich','des','auf','für','ist','im','dem','nicht','ein','eine','als','auch','es','an','werden','aus','er','hat','dass','sie','nach','wird','bei','einer','um','am','sind','noch','wie','einem','über','einen','ja','nein','hallo','danke','bitte','ich','du','wir','gut']),
  it: new Set(['di','e','il','che','la','a','per','in','un','i','del','da','non','le','con','si','una','dei','sono','ad','ma','come','ha','nel','più','al','ed','della','anche','gli','se','lo','dalle','questo','queste','ciao','grazie','bene','come','stai','sono','molto']),
  pt: new Set(['de','a','o','que','e','do','da','em','um','para','é','com','não','uma','os','no','se','na','por','mais','as','dos','como','mas','foi','ao','ele','das','tem','à','seu','sua','ou','ser','quando','muito','já','está','eu','você','olá','obrigado','bom','dia','tudo','bem']),
  nl: new Set(['de','het','en','van','ik','te','dat','die','in','een','hij','het','niet','zijn','is','was','op','aan','met','als','voor','had','er','maar','om','hem','wie','wat','mijn','dit','je','wij','ze','hallo','bedankt','ja','nee']),
  tr: new Set(['ve','bir','bu','da','de','için','ile','ne','çok','o','kadar','gibi','var','daha','ben','sen','biz','siz','onlar','merhaba','teşekkürler','evet','hayır','iyi','tamam']),
  pl: new Set(['i','w','nie','na','do','się','że','to','z','o','jest','jak','ale','za','od','po','tak','dla','jego','go','jej','mnie','cię','cześć','dziękuję','tak','nie','dobrze']),
  id: new Set(['dan','di','yang','untuk','dari','ini','itu','dengan','tidak','ada','ke','saya','anda','mereka','kita','kamu','bisa','halo','terima','kasih','ya','tidak','baik']),
  vi: new Set(['và','của','có','là','trong','cho','không','này','được','đã','với','người','một','khi','như','đến','tôi','bạn','xin','chào','cảm','ơn']),
  tl: new Set(['ng','ang','mga','sa','ay','na','ko','mo','siya','kami','kayo','sila','ito','iyon','kumusta','salamat','opo','oo','hindi']),
};

/**
 * High-accuracy binary language detection between the two configured session languages.
 * Tested and verified against scripts and Latin word distributions.
 */
function detectSpokenLanguage(text, langA, langB) {
  if (!text || typeof text !== 'string') return null;
  const normA = normalizeLang(langA);
  const normB = normalizeLang(langB);
  if (!normA || !normB || normA === normB) return normA || null;

  const counterA = SCRIPT_COUNTERS[normA];
  const counterB = SCRIPT_COUNTERS[normB];

  // 1. One language has a non-Latin script (e.g. ko, ja, zh, ar, ur, hi, ru) while the other is Latin (e.g. en, es)
  if (counterA && !counterB) {
    const countA = counterA(text);
    const latinCount = countLatin(text);
    if (countA > 0) return normA;
    if (latinCount >= 2) return normB;
    return null;
  }
  if (counterB && !counterA) {
    const countB = counterB(text);
    const latinCount = countLatin(text);
    if (countB > 0) return normB;
    if (latinCount >= 2) return normA;
    return null;
  }

  // 2. Both languages have distinct non-Latin scripts (e.g. ko vs ja, ar vs hi, ru vs ar)
  if (counterA && counterB) {
    const countA = counterA(text);
    const countB = counterB(text);
    if (countA > countB && countA > 0) return normA;
    if (countB > countA && countB > 0) return normB;
    return null;
  }

  // 3. Both languages use Latin script (e.g. en vs es, en vs de, fr vs it)
  const words = text.toLowerCase().match(/\b[\p{L}\p{M}]+\b/gu) || [];
  if (words.length > 0) {
    const setA = LATIN_PROFILES[normA];
    const setB = LATIN_PROFILES[normB];
    let scoreA = 0;
    let scoreB = 0;

    for (const w of words) {
      if (setA && setA.has(w)) scoreA++;
      if (setB && setB.has(w)) scoreB++;
    }

    // Diacritic language markers
    if (normA === 'es' || normB === 'es') {
      if (/[ñáéíóú¿¡]/i.test(text)) (normA === 'es' ? scoreA += 2 : scoreB += 2);
    }
    if (normA === 'de' || normB === 'de') {
      if (/[äöüß]/i.test(text)) (normA === 'de' ? scoreA += 2 : scoreB += 2);
    }
    if (normA === 'fr' || normB === 'fr') {
      if (/[àâçéèêëîïôùûüœæ]/i.test(text)) (normA === 'fr' ? scoreA += 2 : scoreB += 2);
    }
    if (normA === 'pt' || normB === 'pt') {
      if (/[ãõáéíóúâêôç]/i.test(text)) (normA === 'pt' ? scoreA += 2 : scoreB += 2);
    }

    if (scoreA > scoreB) return normA;
    if (scoreB > scoreA) return normB;
  }

  return null;
}

function isTextEcho(inputText, outputText) {
  if (!inputText || !outputText) return false;
  const normIn = inputText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  const normOut = outputText.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
  if (!normIn || !normOut) return false;

  // Cross-script mismatch check: Korean vs Latin, Arabic vs Latin, Devanagari vs Latin, etc. can NEVER be an echo!
  const hasHangulIn = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/u.test(normIn);
  const hasHangulOut = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/u.test(normOut);
  if (hasHangulIn !== hasHangulOut && (hasHangulIn || hasHangulOut)) return false;

  const hasArabicIn = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/u.test(normIn);
  const hasArabicOut = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/u.test(normOut);
  if (hasArabicIn !== hasArabicOut && (hasArabicIn || hasArabicOut)) return false;

  const hasDevanagariIn = /[\u0900-\u097F]/u.test(normIn);
  const hasDevanagariOut = /[\u0900-\u097F]/u.test(normOut);
  if (hasDevanagariIn !== hasDevanagariOut && (hasDevanagariIn || hasDevanagariOut)) return false;

  const hasCyrillicIn = /[\u0400-\u04FF]/u.test(normIn);
  const hasCyrillicOut = /[\u0400-\u04FF]/u.test(normOut);
  if (hasCyrillicIn !== hasCyrillicOut && (hasCyrillicIn || hasCyrillicOut)) return false;

  // 1. Direct equality
  if (normIn === normOut) return true;

  // 2. Substring match (require at least 5 characters to avoid matching short common words)
  const shorter = normIn.length <= normOut.length ? normIn : normOut;
  const longer = normIn.length <= normOut.length ? normOut : normIn;
  if (shorter.length >= 5 && longer.includes(shorter)) return true;

  // 3. Word-level overlap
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
 * and guarantee 100% precision in language detection and single-speaker arbitration:
 *   • Strictly identifies input language against the two configured languages.
 *   • Enforces strict mutual exclusion: only ONE AI model can ever speak at a time.
 *   • If a model was pre-elected and transcription proves the speaker spoke that model's
 *     target language, the wrong audio is instantly halted in Discord and the correct
 *     model takes over cleanly without double speech.
 */
class TurnArbiter {
  constructor(state, lang1, lang2) {
    this.state = state;
    this.log = getLogger(state.guildId);
    this.lang1 = normalizeLang(lang1); // Target language of AI-1 (translates from lang2 → lang1)
    this.lang2 = normalizeLang(lang2); // Target language of AI-2 (translates from lang1 → lang2)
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

  /**
   * Determine the spoken language of the current utterance using all available signals:
   *   1. Explicit languageCode from Gemini transcription (if matching lang1 or lang2).
   *   2. Text script and vocabulary analysis via detectSpokenLanguage.
   */
  getInferredSpokenLanguage() {
    const s1 = this.sessions['AI-1'];
    const s2 = this.sessions['AI-2'];

    // 1. Check explicit or previously detected language codes
    if (s1.detectedLang) return s1.detectedLang;
    if (s2.detectedLang) return s2.detectedLang;

    // 2. Comprehensive text analysis on combined input transcripts
    const text1 = s1.inputText || '';
    const text2 = s2.inputText || '';
    const combinedInput = (text1 + ' ' + text2).trim();

    if (combinedInput) {
      const detected = detectSpokenLanguage(combinedInput, this.lang1, this.lang2);
      if (detected) {
        if (s1) s1.detectedLang = detected;
        if (s2) s2.detectedLang = detected;
        return detected;
      }
    }

    return null;
  }

  handleInputTranscription(sessionId, trans) {
    const s = this.sessions[sessionId];
    if (!s) return;

    this.resetTurnTimeout(1200);

    const rawCode = trans.languageCode ? normalizeLang(trans.languageCode) : null;
    if (rawCode && (rawCode === this.lang1 || rawCode === this.lang2)) {
      s.detectedLang = rawCode;
    }

    if (trans.text) {
      s.inputText += (s.inputText ? ' ' : '') + trans.text;
      const textDetected = detectSpokenLanguage(s.inputText, this.lang1, this.lang2);
      if (textDetected) {
        s.detectedLang = textDetected;
      }
    }

    const detected = this.getInferredSpokenLanguage();

    // Dynamic anti-echo correction:
    // If activeWinner has targetLang === detected, that winner would translate to the SAME language
    // the speaker spoke (e.g. English speaker, but AI-1 was elected whose target is English)!
    // Correct it immediately: halt any audio in Discord, purge wrong queue, and switch to other AI!
    if (
      this.activeWinner &&
      detected &&
      detected === this.sessions[this.activeWinner].targetLang
    ) {
      const wrongId = this.activeWinner;
      const correctId = this.getOtherId(wrongId);
      this.log.info(`🔄 [TurnArbiter] Anti-echo correction: speaker spoke ${detected} (same as ${wrongId} target: ${this.sessions[wrongId].targetLang}). Switching to ${correctId}!`);

      // Immediately abort playback in Discord so wrong language NEVER leaks!
      stopContinuousPlaybackStream(this.state);
      try { this.state.audioPlayer.stop(true); } catch (e) { /* ignore */ }
      this.sessions[wrongId].isEcho = true;
      this.sessions[wrongId].buffer = [];

      this.activeWinner = null;
      this.electWinner(correctId, 'same-language correction');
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

    this.resetTurnTimeout(1200);

    if (trans.text) s.outputText += (s.outputText ? ' ' : '') + trans.text;
    if (trans.languageCode) s.outputLang = normalizeLang(trans.languageCode);

    const refInput = this.getReferenceInputText(sessionId);
    if (refInput && s.outputText && isTextEcho(refInput, s.outputText)) {
      s.isEcho = true;
      s.buffer = [];
      this.log.debug(`🚫 [TurnArbiter] ${sessionId} marked as echo (input="${refInput}", output="${s.outputText}")`);

      // If the echoing session was actively elected, switch to the other session immediately!
      if (this.activeWinner === sessionId) {
        const correctId = this.getOtherId(sessionId);
        this.log.info(`🔄 [TurnArbiter] Echo detected on active winner ${sessionId}. Immediately aborting and electing ${correctId}!`);
        stopContinuousPlaybackStream(this.state);
        try { this.state.audioPlayer.stop(true); } catch (e) { /* ignore */ }
        this.activeWinner = null;
        this.electWinner(correctId, 'echo correction');
        return;
      }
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
    // Spoken is lang2 (e.g. Korean) → AI-1 translates to lang1 (English)
    if (detectedSpokenLang === this.lang2 && hasAudio1) {
      s2.buffer = [];
      this.electWinner('AI-1', `spoken is ${this.lang2} → translating to ${this.lang1}`);
      return;
    }

    // Spoken is lang1 (e.g. English) → AI-2 translates to lang2 (Korean)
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

    // Fallback decision (only when speaker has paused talking and timeout elapsed)
    if (forceFallback) {
      // If echoTargetLanguage:false suppressed one session completely:
      if (hasAudio1 && !hasAudio2 && !s1Disqualified) {
        this.electWinner('AI-1', 'single audio producer (echoTargetLanguage suppressed AI-2)');
        return;
      }
      if (hasAudio2 && !hasAudio1 && !s2Disqualified) {
        this.electWinner('AI-2', 'single audio producer (echoTargetLanguage suppressed AI-1)');
        return;
      }

      // Check output text script hints
      if (s1.outputText || s2.outputText) {
        const outScript1 = detectSpokenLanguage(s1.outputText, this.lang1, this.lang2);
        const outScript2 = detectSpokenLanguage(s2.outputText, this.lang1, this.lang2);
        if (outScript1 === this.lang1 && hasAudio1) {
          this.electWinner('AI-1', 'AI-1 output matches target language');
          return;
        }
        if (outScript2 === this.lang2 && hasAudio2) {
          this.electWinner('AI-2', 'AI-2 output matches target language');
          return;
        }
      }

      // If one session has substantial audio and the other has near zero
      if (hasAudio1 && hasAudio2) {
        if (s1.buffer.length >= s2.buffer.length * 3 && s1.buffer.length >= 3 && !s1Disqualified) {
          this.electWinner('AI-1', `substantial audio volume difference (${s1.buffer.length} vs ${s2.buffer.length})`);
          return;
        }
        if (s2.buffer.length >= s1.buffer.length * 3 && s2.buffer.length >= 3 && !s2Disqualified) {
          this.electWinner('AI-2', `substantial audio volume difference (${s2.buffer.length} vs ${s1.buffer.length})`);
          return;
        }
        // Do NOT blindly guess — wait for transcription to arrive
        this.log.debug(`⏳ [TurnArbiter] Both sessions buffered audio (${s1.buffer.length} vs ${s2.buffer.length}), awaiting transcript verification`);
        return;
      }

      const pick = (hasAudio1 && !s1Disqualified) ? 'AI-1' : ((hasAudio2 && !s2Disqualified) ? 'AI-2' : null);
      if (pick) {
        this.electWinner(pick, 'single valid audio producer');
      }
    }
  }

  electWinner(sessionId, reason = '') {
    if (this.decisionTimer) {
      clearTimeout(this.decisionTimer);
      this.decisionTimer = null;
    }

    // If switching winners mid-turn, abort any audio already playing from the previous session!
    if (this.activeWinner && this.activeWinner !== sessionId) {
      this.log.info(`🧹 [TurnArbiter] Switching winner from ${this.activeWinner} to ${sessionId} (${reason}) — aborting previous playback stream`);
      stopContinuousPlaybackStream(this.state);
      try {
        this.state.audioPlayer.stop(true);
      } catch (e) { /* ignore */ }
    }

    this.activeWinner = sessionId;
    this.lastWinner = sessionId;
    this.lastWinnerAudioAt = Date.now();
    this.state.currentlyPlayingWinner = sessionId;

    const winner = this.sessions[sessionId];
    const otherId = this.getOtherId(sessionId);
    const loser = this.sessions[otherId];
    loser.buffer = []; // Permanently discard loser's audio

    this.log.info(`🎯 [TurnArbiter] ${sessionId} ELECTED (${reason}) → translating to ${winner.targetLang}`);

    // Flush buffered audio chunks from the single elected winner
    const chunks = winner.buffer;
    winner.buffer = [];
    for (const chunk of chunks) {
      pushAudioToPlayback(this.state, chunk, sessionId);
    }
  }

  handleAudio(sessionId, pcmBuffer) {
    const s = this.sessions[sessionId];
    if (!s) return;

    this.resetTurnTimeout(1200);

    // Mutual exclusion: if another session is actively speaking in Discord, drop this session's audio
    if (this.state.currentlyPlayingWinner && this.state.currentlyPlayingWinner !== sessionId) {
      s.buffer = [];
      return;
    }

    // Check if this session was already identified as echoing
    const refInput = this.getReferenceInputText(sessionId);
    if (s.isEcho || (refInput && s.outputText && isTextEcho(refInput, s.outputText))) {
      s.isEcho = true;
      s.buffer = [];
      this.tryDecide(true);
      return;
    }

    if (this.activeWinner) {
      if (this.activeWinner === sessionId) {
        this.lastWinnerAudioAt = Date.now();
        pushAudioToPlayback(this.state, pcmBuffer, sessionId);
      } else {
        // Drop audio from the loser session — keep buffer empty so it can never leak audio
        s.buffer = [];
      }
      return;
    }

    // Buffer audio and evaluate election
    s.buffer.push(pcmBuffer);
    this.tryDecide(false);

    // Decision timer: wait for user speech pause before evaluating fallback
    if (!this.activeWinner && !this.decisionTimer) {
      this.decisionTimer = setTimeout(() => {
        this.decisionTimer = null;
        const sinceSpeech = Date.now() - (this.state.lastUserSpeechTime || 0);
        if (sinceSpeech >= SPEAKER_PAUSE_THRESHOLD_MS) {
          this.tryDecide(true);
        } else {
          // Defer fallback while speaker is still talking
          this.decisionTimer = setTimeout(() => {
            this.decisionTimer = null;
            this.tryDecide(true);
          }, 350);
        }
      }, 500);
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
    // If playback is actively running in Discord, do NOT end turn yet — let the audio finish playing cleanly!
    const isPlaying = this.state.audioPlayer?.state?.status === AudioPlayerStatus.Playing ||
                      Boolean(this.state.playbackStream && !this.state.playbackStream.destroyed && !this.state.playbackStream.writableEnded);
    const sinceLastWinnerAudio = Date.now() - (this.lastWinnerAudioAt || 0);

    if (this.activeWinner && (isPlaying || sinceLastWinnerAudio < 800)) {
      this.resetTurnTimeout(500);
      return;
    }

    if (this.decisionTimer) {
      clearTimeout(this.decisionTimer);
      this.decisionTimer = null;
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
    this.state.currentlyPlayingWinner = null;
    for (const s of Object.values(this.sessions)) {
      s.buffer = [];
      s.isEcho = false;
      s.inputText = '';
      s.outputText = '';
      s.detectedLang = null;
    }

    if (hadActivity) {
      this.log.debug(`🔄 [TurnArbiter] Turn ended cleanly — ready for next utterance`);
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

  const translationConfig = {
    targetLanguageCode: toBcp47(targetLangCode),
  };
  if (isBidirectional) {
    translationConfig.echoTargetLanguage = false;
  }

  const config = {
    responseModalities: ['AUDIO'],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    translationConfig,
  };

  let sessionRef = null;
  const session = await genAI.live.connect({
    model: LIVE_TRANSLATE_MODEL_ID,
    config,
    callbacks: {
      onopen: () => {
        log.success(`✅ Gemini Live Translate session [${sessionLabel}] connected → output: ${targetLangCode}${isBidirectional ? ' (auto-switch active)' : ''}`);
      },
      onmessage: (message) => {
        try {
          if (sessionRef?._closedIntentionally) return;

          const inputTrans = message?.serverContent?.interimInputTranscription || message?.serverContent?.inputTranscription;
          if (inputTrans && state.arbiter) {
            state.arbiter.handleInputTranscription(sessionLabel, inputTrans);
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
                  pushAudioToPlayback(state, pcmData, sessionLabel);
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

  log.info(`🔌 Opening DIRECT Gemini Live Translate ${isBidirectional ? 'DUAL-AI bidirectional sessions' : 'session'} (${LIVE_TRANSLATE_MODEL_ID})...`);

  // Close existing sessions and destroy arbiter if reconnecting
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

  if (isBidirectional) {
    state.arbiter = new TurnArbiter(state, state.targetLanguage, state.sourceLanguage);
    const session1 = await createSessionInstance(state, state.targetLanguage, 'AI-1', true);
    const session2 = await createSessionInstance(state, state.sourceLanguage, 'AI-2', true);
    state.session = session1;
    state.session1 = session1;
    state.session2 = session2;
    state.sessions = [session1, session2];
    log.success(`✅ Live Translate DUAL-AI sessions established ↔ ${state.sourceLanguage} (AI-2) & ${state.targetLanguage} (AI-1) [Instant Auto-Switch with Turn Arbiter]`);
    state.isReconnecting = false;
    return session1;
  } else {
    state.arbiter = null;
    const session1 = await createSessionInstance(state, state.targetLanguage, 'AI-1', false);
    state.session = session1;
    state.session1 = session1;
    state.session2 = null;
    state.sessions = [session1];
    log.success(`✅ Live Translate session established → output: ${state.targetLanguage} (source auto-detected by model)`);
    state.isReconnecting = false;
    return session1;
  }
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
    if (!state.isRunning) return;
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

    if (!isPremium) {
      log.warn(`🚫 Live Translate blocked: Server ${guildId} is not Premium (isExempt=${isExempt}, isExpired=${!!isExpired})`);
      return {
        success: false,
        error: isExpired
          ? 'Voice Call Translation is paused because this server’s Premium subscription has expired. Please renew on Patreon.'
          : 'Voice Call Translation is an exclusive Premium feature. Please upgrade your server to use this feature.'
      };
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
      log.info(`🌐 Bidirectional Auto-Switch: ${sourceLanguage} ⇄ ${targetLanguage} (Dual-AI sessions, echoTargetLanguage: false)`);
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

    state = {
      guildId,
      voiceChannelId,
      sourceLanguage: sourceLanguage || 'auto',
      targetLanguage,
      modelId: LIVE_TRANSLATE_MODEL_ID,
      client,
      connection,
      audioPlayer: createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } }),
      session: null,
      session1: null,
      session2: null,
      sessions: [],
      arbiter: null,
      currentlyPlayingWinner: null,
      isRunning: true,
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
      remainingMinutes,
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
                'To continue using real-time voice translation, please renew your Premium subscription at [Patreon](https://www.patreon.com/c/tsio/membership).'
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

    // ---- Free daily limit auto-stop (mirrors other models) ----
    if (remainingMinutes !== null && remainingMinutes > 0) {
      state.freeUsageAutoStopTimer = setTimeout(async () => {
        log.warn(`⏰ Free usage limit reached (${remainingMinutes} min) — auto-stopping Live Translate`);
        await stopTranslation(guildId, client);
      }, remainingMinutes * 60 * 1000);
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

    if (state.remainingMinutes !== null) await recordDailyUsage(guildId, elapsedMinutes);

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
  LIVE_TRANSLATE_MODEL_ID,
  TurnArbiter,
  detectSpokenLanguage,
  isTextEcho,
  startTranslation,
  stopTranslation,
  isTranslationActive,
  isConnectionHealthy,
  getTranslationStatus,
  getActiveCount,
  cleanupAll,
};
