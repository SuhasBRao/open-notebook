'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import apiClient from '@/lib/api/client'

export type VoiceState = 'off' | 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking'
export type VoiceEngine = 'browser' | 'sarvam'
export type SttEngine = 'browser' | 'whisper' | 'sarvam'

export interface VoicePreferences {
  ttsEngine: VoiceEngine
  sttEngine: SttEngine
  browserVoice: string
  sarvamVoice: string
  sarvamLanguage: string
  /** 10 (least sensitive, noisy rooms) to 90 (most sensitive, quiet rooms). */
  vadSensitivity: number
}

const PREFS_KEY = 'open-notebook.voice-prefs'

export const DEFAULT_VOICE_PREFS: VoicePreferences = {
  ttsEngine: 'browser',
  sttEngine: 'browser',
  browserVoice: '',
  sarvamVoice: 'shubh_en_narration',
  sarvamLanguage: 'en-IN',
  vadSensitivity: 40,
}

export const SARVAM_VOICES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'shubh_en_narration', label: 'Shubh · English Narration' },
  { id: 'simran_en_conversation', label: 'Simran · English Conversation' },
  { id: 'amelia_en_conversational', label: 'Amelia · English Conversational' },
  { id: 'sophia_en_conversational', label: 'Sophia · English Conversational' },
  { id: 'dev_en_conversational', label: 'Dev · English Conversational' },
  { id: 'ishita_en_customer', label: 'Ishita · English Clear' },
  { id: 'shubh_enhi_companion', label: 'Shubh · Hinglish Companion' },
  { id: 'simran_enhi_companion', label: 'Simran · Hinglish Companion' },
  { id: 'aditya_hi_conversational', label: 'Aditya · Hindi Conversational' },
  { id: 'ritu_hi_conversation', label: 'Ritu · Hindi Conversation' },
  { id: 'shreya_hi_conversational', label: 'Shreya · Hindi Conversational' },
]

export const SARVAM_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'en-IN', label: 'English (India)' },
  { code: 'hi-IN', label: 'Hindi' },
  { code: 'bn-IN', label: 'Bengali' },
  { code: 'ta-IN', label: 'Tamil' },
  { code: 'te-IN', label: 'Telugu' },
  { code: 'gu-IN', label: 'Gujarati' },
  { code: 'kn-IN', label: 'Kannada' },
  { code: 'ml-IN', label: 'Malayalam' },
  { code: 'mr-IN', label: 'Marathi' },
  { code: 'pa-IN', label: 'Punjabi' },
  { code: 'od-IN', label: 'Odia' },
]

function loadPrefs(): VoicePreferences {
  if (typeof window === 'undefined') return DEFAULT_VOICE_PREFS
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return DEFAULT_VOICE_PREFS
    return { ...DEFAULT_VOICE_PREFS, ...JSON.parse(raw) }
  } catch {
    return DEFAULT_VOICE_PREFS
  }
}

export function pickBrowserVoice(
  voices: SpeechSynthesisVoice[],
  preferredName: string
): SpeechSynthesisVoice | undefined {
  if (preferredName) {
    const exact = voices.find((v) => v.name === preferredName)
    if (exact) return exact
  }
  // Prefer Edge "Online (Natural)" neural voices in US/GB English first.
  return (
    voices.find(
      (v) =>
        /^en-(US|GB)$/i.test(v.lang) &&
        /Natural/i.test(v.name) &&
        /Aria|Jenny|Guy|Sonia|Ryan/i.test(v.name)
    ) ||
    voices.find((v) => /^en-(US|GB)$/i.test(v.lang) && /Natural/i.test(v.name)) ||
    voices.find((v) => /^en/i.test(v.lang) && /Natural/i.test(v.name)) ||
    voices.find((v) => /^en-(US|GB)$/i.test(v.lang)) ||
    voices.find((v) => /^en/i.test(v.lang))
  )
}

interface SpeechRecognitionLike {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike
    webkitSpeechRecognition?: new () => SpeechRecognitionLike
  }
  return w.SpeechRecognition || w.webkitSpeechRecognition || null
}

const TARGET_RATE = 16000
const MIN_START_RMS = 0.032 // minimum speech onset RMS at default sensitivity
const MIN_BARGE_RMS = 0.09 // higher bar while our own voice is playing, to ignore echo
const BARGE_CHUNKS = 5 // ~400ms sustained speech required to interrupt playback
const BARGE_COOLDOWN_MS = 500 // ignore speaker onset echo right as playback begins
const CALIBRATION_S = 0.5 // initial ambient noise floor sampling window
const MIN_ONSET_S = 0.32 // ignore short bursts/clicks below ~320ms
const END_SILENCE_S = 1.1
const IDLE_TIMEOUT_S = 15
const MAX_UTTERANCE_S = 30
const MIN_UTTERANCE_S = 0.4
const PREROLL_CHUNKS = 4
const SR_COMMIT_DELAY_MS = 1100

function sensitivityScale(sensitivity: number): number {
  const clamped = Math.max(10, Math.min(90, sensitivity || 40))
  return Math.pow(2, (50 - clamped) / 25)
}

function rms(buf: Float32Array) {
  let sum = 0
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
  return Math.sqrt(sum / buf.length)
}

function encodeWav(chunks: Float32Array[], inRate: number): Blob {
  let total = 0
  for (const c of chunks) total += c.length
  const ratio = inRate / TARGET_RATE
  const outLen = Math.floor(total / ratio)
  const flat = new Float32Array(total)
  let o = 0
  for (const c of chunks) {
    flat.set(c, o)
    o += c.length
  }
  const view = new DataView(new ArrayBuffer(44 + outLen * 2))
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i))
  }
  w(0, 'RIFF')
  view.setUint32(4, 36 + outLen * 2, true)
  w(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, TARGET_RATE, true)
  view.setUint32(28, TARGET_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  w(36, 'data')
  view.setUint32(40, outLen * 2, true)
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const s = flat[i0] * (1 - frac) + (flat[Math.min(i0 + 1, total - 1)] ?? 0) * frac
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true)
  }
  return new Blob([view], { type: 'audio/wav' })
}

// Drop markdown and [source:...] citations so they are not read aloud.
export function speakableText(md: string): string {
  return md
    .replace(/\[\[?[a-z_]+:[A-Za-z0-9_]+\]?\]/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\s]*[-*+]\s+/gm, '')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

// Short sentence groups let playback start after the first chunk is synthesized.
export function splitSentences(text: string, maxLen = 240): string[] {
  const parts = text.split(/(?<=[.!?।…])\s+/)
  const out: string[] = []
  let cur = ''
  for (const p of parts) {
    if (cur && (cur + ' ' + p).length > maxLen) {
      out.push(cur)
      cur = p
    } else {
      cur = cur ? cur + ' ' + p : p
    }
    if (cur.length >= 60 && /[.!?।…]$/.test(cur)) {
      out.push(cur)
      cur = ''
    }
  }
  if (cur) out.push(cur)
  return out.flatMap((s) => (s.length > 2400 ? s.match(/.{1,2400}/g) ?? [s] : [s]))
}

interface Options {
  // Called with the transcript; resolves true if the message was sent.
  onTranscript: (text: string) => Promise<boolean>
  onError?: (message: string) => void
}

export function useVoiceChat({ onTranscript, onError }: Options) {
  const [state, setStateRaw] = useState<VoiceState>('off')
  const stateRef = useRef<VoiceState>('off')
  const setState = useCallback((s: VoiceState) => {
    stateRef.current = s
    setStateRaw(s)
  }, [])

  const [prefs, setPrefsState] = useState<VoicePreferences>(loadPrefs)
  const prefsRef = useRef(prefs)
  const updatePrefs = useCallback((patch: Partial<VoicePreferences>) => {
    setPrefsState((prev) => {
      const next = { ...prev, ...patch }
      prefsRef.current = next
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(PREFS_KEY, JSON.stringify(next))
        } catch {
          /* ignore storage errors */
        }
      }
      return next
    })
  }, [])

  const [browserVoices, setBrowserVoices] = useState<SpeechSynthesisVoice[]>([])
  useEffect(() => {
    if (typeof window === 'undefined' || typeof speechSynthesis === 'undefined') return
    const load = () => setBrowserVoices(speechSynthesis.getVoices())
    load()
    speechSynthesis.addEventListener('voiceschanged', load)
    return () => speechSynthesis.removeEventListener('voiceschanged', load)
  }, [])

  const [browserSttSupported] = useState<boolean>(() => Boolean(getSpeechRecognitionCtor()))
  const [sttFallback, setSttFallback] = useState(false)
  const effectiveStt: SttEngine =
    prefs.sttEngine === 'browser' && (!browserSttSupported || sttFallback)
      ? 'whisper'
      : prefs.sttEngine
  const effectiveSttRef = useRef<SttEngine>(effectiveStt)
  useEffect(() => {
    effectiveSttRef.current = effectiveStt
  }, [effectiveStt])

  const ctxRef = useRef<AudioContext | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const procRef = useRef<ScriptProcessorNode | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const recogRef = useRef<SpeechRecognitionLike | null>(null)
  const startRecogRef = useRef<() => void>(() => {})
  const srTimerRef = useRef<number | null>(null)
  const speakGen = useRef(0)
  const cbRef = useRef({ onTranscript, onError })
  useEffect(() => {
    cbRef.current = { onTranscript, onError }
  })

  const rec = useRef({
    chunks: [] as Float32Array[],
    pre: [] as Float32Array[],
    heard: false,
    onsetS: 0,
    onsetChunks: [] as Float32Array[],
    noiseFloor: 0.01,
    calibratingS: 0,
    silent: 0,
    idle: 0,
    total: 0,
    barge: 0,
    speakStartedAt: 0,
  })

  const resetRec = (keepNoiseFloor = true) => {
    const prevFloor = keepNoiseFloor ? rec.current.noiseFloor : 0.01
    rec.current = {
      chunks: [],
      pre: [],
      heard: false,
      onsetS: 0,
      onsetChunks: [],
      noiseFloor: prevFloor,
      calibratingS: keepNoiseFloor ? CALIBRATION_S : 0,
      silent: 0,
      idle: 0,
      total: 0,
      barge: 0,
      speakStartedAt: 0,
    }
  }

  const stopRecognition = useCallback(() => {
    if (srTimerRef.current !== null) {
      window.clearTimeout(srTimerRef.current)
      srTimerRef.current = null
    }
    const r = recogRef.current
    recogRef.current = null
    if (r) {
      r.onresult = null
      r.onerror = null
      r.onend = null
      try {
        r.abort()
      } catch {
        /* ignore */
      }
    }
  }, [])

  const startRecognition = useCallback(() => {
    if (recogRef.current || effectiveSttRef.current !== 'browser') return
    const Ctor = getSpeechRecognitionCtor()
    if (!Ctor) return
    const r = new Ctor()
    r.lang = prefsRef.current.ttsEngine === 'sarvam' ? prefsRef.current.sarvamLanguage : 'en-US'
    r.interimResults = true
    r.continuous = true

    let finalText = ''
    let interimText = ''

    const commit = async () => {
      srTimerRef.current = null
      const said = `${finalText} ${interimText}`.replace(/\s+/g, ' ').trim()
      finalText = ''
      interimText = ''
      if (!said) {
        if (stateRef.current === 'hearing') setState('listening')
        return
      }
      if (stateRef.current !== 'listening' && stateRef.current !== 'hearing') return
      stopRecognition()
      setState('thinking')
      const sent = await cbRef.current.onTranscript(said)
      if (!sent && (stateRef.current as VoiceState) === 'thinking') {
        setState('listening')
        startRecogRef.current()
      }
    }

    r.onresult = (e) => {
      if (stateRef.current !== 'listening' && stateRef.current !== 'hearing') return
      let nextFinal = ''
      let nextInterim = ''
      for (let i = 0; i < e.results.length; i++) {
        const res = e.results[i]
        const part = res[0]?.transcript ?? ''
        if (res.isFinal) nextFinal += part + ' '
        else nextInterim += part
      }
      finalText = nextFinal
      interimText = nextInterim
      if ((finalText + interimText).trim()) {
        setState('hearing')
        if (srTimerRef.current !== null) window.clearTimeout(srTimerRef.current)
        srTimerRef.current = window.setTimeout(() => {
          void commit()
        }, SR_COMMIT_DELAY_MS)
      }
    }

    r.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'network') {
        setSttFallback(true)
        stopRecognition()
        cbRef.current.onError?.('Browser speech recognition unavailable — switched to free Local Whisper')
        if (stateRef.current === 'hearing') setState('listening')
      }
    }

    r.onend = () => {
      recogRef.current = null
      if (
        effectiveSttRef.current === 'browser' &&
        (stateRef.current === 'listening' || stateRef.current === 'hearing')
      ) {
        window.setTimeout(() => {
          if (
            effectiveSttRef.current === 'browser' &&
            (stateRef.current === 'listening' || stateRef.current === 'hearing')
          ) {
            startRecogRef.current()
          }
        }, 150)
      }
    }

    recogRef.current = r
    try {
      r.start()
    } catch {
      recogRef.current = null
    }
  }, [setState, stopRecognition])

  useEffect(() => {
    startRecogRef.current = startRecognition
  }, [startRecognition])

  const interrupt = useCallback(() => {
    speakGen.current++
    if (typeof window !== 'undefined' && typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel()
    }
    const a = audioRef.current
    if (a) {
      a.pause()
      a.src = ''
      audioRef.current = null
    }
  }, [])

  const finishUtterance = useCallback(
    async (rate: number) => {
      const chunks = rec.current.chunks
      const seconds = chunks.reduce((n, c) => n + c.length, 0) / rate
      resetRec()
      if (seconds < MIN_UTTERANCE_S) {
        setState('listening')
        return
      }
      setState('transcribing')
      try {
        const form = new FormData()
        form.append('file', encodeWav(chunks, rate), 'speech.wav')
        const sttChoice = effectiveSttRef.current === 'sarvam' ? 'sarvam' : 'whisper'
        form.append('engine', sttChoice)
        const lang = sttChoice === 'sarvam' ? prefsRef.current.sarvamLanguage : ''
        if (lang) form.append('language', lang)
        const { data } = await apiClient.post<{ text: string }>('/voice/transcribe', form)
        const text = (data.text || '').trim()
        if (!text) {
          setState('listening')
          return
        }
        setState('thinking')
        const sent = await cbRef.current.onTranscript(text)
        if (!sent) setState('listening')
      } catch {
        cbRef.current.onError?.('Could not transcribe the recording')
        setState('listening')
      }
    },
    [setState]
  )

  const stop = useCallback(() => {
    interrupt()
    stopRecognition()
    procRef.current?.disconnect()
    procRef.current = null
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    void ctxRef.current?.close()
    ctxRef.current = null
    resetRec()
    setState('off')
  }, [interrupt, setState, stopRecognition])

  const start = useCallback(async () => {
    if (stateRef.current !== 'off') return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      })
      const ctx = new AudioContext()
      const src = ctx.createMediaStreamSource(stream)
      const proc = ctx.createScriptProcessor(4096, 1, 1)
      const sink = ctx.createGain()
      sink.gain.value = 0
      src.connect(proc)
      proc.connect(sink)
      sink.connect(ctx.destination)
      streamRef.current = stream
      ctxRef.current = ctx
      procRef.current = proc
      resetRec(false)
      setState('listening')
      if (effectiveSttRef.current === 'browser') startRecognition()

      proc.onaudioprocess = (e) => {
        const data = new Float32Array(e.inputBuffer.getChannelData(0))
        const level = rms(data)
        const dt = data.length / ctx.sampleRate
        const r = rec.current
        const st = stateRef.current
        const scale = sensitivityScale(prefsRef.current.vadSensitivity)
        const startThresh = Math.max(MIN_START_RMS * scale, r.noiseFloor * (2.6 * scale))

        if (st === 'speaking') {
          if (Date.now() - r.speakStartedAt < BARGE_COOLDOWN_MS) {
            r.barge = 0
            r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
            return
          }
          // Barge-in: sustained loud input above echo floor interrupts playback.
          const bargeThresh = Math.max(MIN_BARGE_RMS * scale, r.noiseFloor * 4.0)
          r.barge = level > bargeThresh ? r.barge + 1 : 0
          if (r.barge >= BARGE_CHUNKS) {
            interrupt()
            resetRec(true)
            if (effectiveSttRef.current === 'browser') {
              setState('listening')
              startRecognition()
            } else {
              r.chunks = [...r.pre, data]
              rec.current.heard = true
              setState('hearing')
            }
          } else {
            r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
          }
          return
        }
        // When browser SpeechRecognition is active, it handles speech capture & end-of-turn.
        if (effectiveSttRef.current === 'browser') return
        if (st !== 'listening' && st !== 'hearing') return

        if (r.calibratingS < CALIBRATION_S) {
          r.calibratingS += dt
          r.noiseFloor = r.calibratingS <= dt ? level : r.noiseFloor * 0.75 + level * 0.25
          r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
          return
        }

        if (!r.heard) {
          if (level > startThresh) {
            r.onsetS += dt
            r.onsetChunks.push(data)
            if (r.onsetS >= MIN_ONSET_S) {
              r.heard = true
              r.chunks = [...r.pre, ...r.onsetChunks]
              r.total = r.chunks.length * dt
              r.silent = 0
              r.onsetS = 0
              r.onsetChunks = []
              setState('hearing')
            }
          } else {
            r.onsetS = 0
            r.onsetChunks = []
            r.noiseFloor = r.noiseFloor * 0.94 + level * 0.06
            r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
            r.idle += dt
            if (r.idle > IDLE_TIMEOUT_S) r.idle = 0
          }
          return
        }
        r.chunks.push(data)
        r.total += dt
        r.silent = level > startThresh * 0.65 ? 0 : r.silent + dt
        if (r.silent >= END_SILENCE_S || r.total >= MAX_UTTERANCE_S) {
          void finishUtterance(ctx.sampleRate)
        }
      }
    } catch {
      cbRef.current.onError?.('Microphone access was denied or is unavailable')
      stop()
    }
  }, [finishUtterance, interrupt, setState, startRecognition, stop])

  const resumeListening = useCallback(() => {
    if (stateRef.current === 'off') return
    setState('listening')
    if (effectiveSttRef.current === 'browser') startRecognition()
  }, [setState, startRecognition])

  // Speak text sentence by sentence; shared between Browser speechSynthesis and Sarvam TTS.
  const speak = useCallback(
    async (text: string) => {
      const sentences = splitSentences(text)
      if (!sentences.length || stateRef.current === 'off') {
        resumeListening()
        return
      }
      const gen = ++speakGen.current
      stopRecognition()
      setState('speaking')
      resetRec(true)
      rec.current.speakStartedAt = Date.now()

      const useBrowser =
        prefsRef.current.ttsEngine === 'browser' &&
        typeof window !== 'undefined' &&
        typeof speechSynthesis !== 'undefined'

      if (useBrowser) {
        const voices = speechSynthesis.getVoices()
        const voice = pickBrowserVoice(voices, prefsRef.current.browserVoice)
        for (const s of sentences) {
          if (gen !== speakGen.current) return
          await new Promise<void>((resolve) => {
            const u = new SpeechSynthesisUtterance(s)
            if (voice) u.voice = voice
            u.onend = () => resolve()
            u.onerror = () => resolve()
            speechSynthesis.speak(u)
          })
          if (gen !== speakGen.current) return
        }
        if (gen === speakGen.current && stateRef.current === 'speaking') {
          resumeListening()
        }
        return
      }

      const synth = (s: string) =>
        apiClient
          .post(
            '/voice/speak',
            {
              text: s,
              voice: prefsRef.current.sarvamVoice,
              language: prefsRef.current.sarvamLanguage,
            },
            { responseType: 'blob' }
          )
          .then((r) => URL.createObjectURL(r.data as Blob))
      let next: Promise<string> = synth(sentences[0])
      try {
        for (let i = 0; i < sentences.length; i++) {
          const url = await next
          if (gen !== speakGen.current) {
            URL.revokeObjectURL(url)
            return
          }
          if (i + 1 < sentences.length) next = synth(sentences[i + 1])
          await new Promise<void>((resolve) => {
            const a = new Audio(url)
            audioRef.current = a
            const done = () => {
              URL.revokeObjectURL(url)
              resolve()
            }
            a.onended = done
            a.onerror = done
            a.onpause = done
            a.play().catch(done)
          })
          if (gen !== speakGen.current) return
        }
      } catch {
        cbRef.current.onError?.('Could not read the answer aloud')
      }
      if (gen === speakGen.current && stateRef.current === 'speaking') {
        audioRef.current = null
        resumeListening()
      }
    },
    [resumeListening, setState, stopRecognition]
  )

  useEffect(() => stop, [stop])

  return {
    state,
    start,
    stop,
    speak,
    interrupt,
    resumeListening,
    prefs,
    updatePrefs,
    browserVoices,
    browserSttSupported,
    effectiveStt,
    sttFallback,
  }
}

/** Standalone sentence-chunked playback for replaying individual AI messages. */
export function useSpeakMessage(onError?: (message: string) => void) {
  const [isPlaying, setIsPlaying] = useState(false)
  const genRef = useRef(0)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  const stop = useCallback(() => {
    genRef.current++
    if (typeof window !== 'undefined' && typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel()
    }
    const a = audioRef.current
    if (a) {
      a.pause()
      a.src = ''
      audioRef.current = null
    }
    setIsPlaying(false)
  }, [])

  const speak = useCallback(
    async (rawMarkdown: string) => {
      const clean = speakableText(rawMarkdown)
      const sentences = splitSentences(clean)
      if (!sentences.length) return
      stop()
      const gen = ++genRef.current
      setIsPlaying(true)
      const p = loadPrefs()
      const useBrowser =
        p.ttsEngine === 'browser' &&
        typeof window !== 'undefined' &&
        typeof speechSynthesis !== 'undefined'

      if (useBrowser) {
        const voice = pickBrowserVoice(speechSynthesis.getVoices(), p.browserVoice)
        for (const s of sentences) {
          if (gen !== genRef.current) return
          await new Promise<void>((resolve) => {
            const u = new SpeechSynthesisUtterance(s)
            if (voice) u.voice = voice
            u.onend = () => resolve()
            u.onerror = () => resolve()
            speechSynthesis.speak(u)
          })
          if (gen !== genRef.current) return
        }
        if (gen === genRef.current) setIsPlaying(false)
        return
      }

      const synth = (s: string) =>
        apiClient
          .post(
            '/voice/speak',
            { text: s, voice: p.sarvamVoice, language: p.sarvamLanguage },
            { responseType: 'blob' }
          )
          .then((r) => URL.createObjectURL(r.data as Blob))
      let next: Promise<string> = synth(sentences[0])
      try {
        for (let i = 0; i < sentences.length; i++) {
          const url = await next
          if (gen !== genRef.current) {
            URL.revokeObjectURL(url)
            return
          }
          if (i + 1 < sentences.length) next = synth(sentences[i + 1])
          await new Promise<void>((resolve) => {
            const a = new Audio(url)
            audioRef.current = a
            const done = () => {
              URL.revokeObjectURL(url)
              resolve()
            }
            a.onended = done
            a.onerror = done
            a.onpause = done
            a.play().catch(done)
          })
          if (gen !== genRef.current) return
        }
      } catch {
        onError?.('Could not read the message aloud')
      }
      if (gen === genRef.current) {
        audioRef.current = null
        setIsPlaying(false)
      }
    },
    [onError, stop]
  )

  useEffect(() => stop, [stop])

  return { isPlaying, speak, stop }
}
