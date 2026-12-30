'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import apiClient from '@/lib/api/client'

export type VoiceState = 'off' | 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking'

const TARGET_RATE = 16000
const START_RMS = 0.02 // speech onset while listening
const BARGE_RMS = 0.07 // higher bar while our own voice is playing, to ignore echo
const BARGE_CHUNKS = 3
const END_SILENCE_S = 1.1
const IDLE_TIMEOUT_S = 15
const MAX_UTTERANCE_S = 30
const MIN_UTTERANCE_S = 0.4
const PREROLL_CHUNKS = 3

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
  language?: string
}

export function useVoiceChat({ onTranscript, onError, language }: Options) {
  const [state, setStateRaw] = useState<VoiceState>('off')
  const stateRef = useRef<VoiceState>('off')
  const setState = useCallback((s: VoiceState) => {
    stateRef.current = s
    setStateRaw(s)
  }, [])

  const ctxRef = useRef<AudioContext | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const procRef = useRef<ScriptProcessorNode | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const speakGen = useRef(0)
  const cbRef = useRef({ onTranscript, onError, language })
  useEffect(() => {
    cbRef.current = { onTranscript, onError, language }
  })

  const rec = useRef({
    chunks: [] as Float32Array[],
    pre: [] as Float32Array[],
    heard: false,
    silent: 0,
    idle: 0,
    total: 0,
    barge: 0,
  })

  const resetRec = () => {
    rec.current = { chunks: [], pre: [], heard: false, silent: 0, idle: 0, total: 0, barge: 0 }
  }

  const interrupt = useCallback(() => {
    speakGen.current++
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
        if (cbRef.current.language) form.append('language', cbRef.current.language)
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
    procRef.current?.disconnect()
    procRef.current = null
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    void ctxRef.current?.close()
    ctxRef.current = null
    resetRec()
    setState('off')
  }, [interrupt, setState])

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
      resetRec()
      setState('listening')

      proc.onaudioprocess = (e) => {
        const data = new Float32Array(e.inputBuffer.getChannelData(0))
        const level = rms(data)
        const dt = data.length / ctx.sampleRate
        const r = rec.current
        const st = stateRef.current

        if (st === 'speaking') {
          // Barge-in: sustained loud input while we are talking interrupts playback.
          r.barge = level > BARGE_RMS ? r.barge + 1 : 0
          if (r.barge >= BARGE_CHUNKS) {
            interrupt()
            resetRec()
            r.chunks = [...r.pre, data]
            rec.current.heard = true
            setState('hearing')
          } else {
            r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
          }
          return
        }
        if (st !== 'listening' && st !== 'hearing') return

        if (!r.heard) {
          if (level > START_RMS) {
            r.heard = true
            r.chunks = [...r.pre, data]
            r.total = r.chunks.length * dt
            r.silent = 0
            setState('hearing')
          } else {
            r.pre = [...r.pre.slice(-(PREROLL_CHUNKS - 1)), data]
            r.idle += dt
            if (r.idle > IDLE_TIMEOUT_S) r.idle = 0
          }
          return
        }
        r.chunks.push(data)
        r.total += dt
        r.silent = level > START_RMS * 0.6 ? 0 : r.silent + dt
        if (r.silent >= END_SILENCE_S || r.total >= MAX_UTTERANCE_S) {
          void finishUtterance(ctx.sampleRate)
        }
      }
    } catch {
      cbRef.current.onError?.('Microphone access was denied or is unavailable')
      stop()
    }
  }, [finishUtterance, interrupt, setState, stop])

  // Speak text sentence by sentence; the next sentence is synthesized while the current one plays.
  const speak = useCallback(
    async (text: string) => {
      const sentences = splitSentences(text)
      if (!sentences.length || stateRef.current === 'off') {
        if (stateRef.current !== 'off') setState('listening')
        return
      }
      const gen = ++speakGen.current
      setState('speaking')
      resetRec()
      const synth = (s: string) =>
        apiClient
          .post('/voice/speak', { text: s }, { responseType: 'blob' })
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
        setState('listening')
      }
    },
    [setState]
  )

  const resumeListening = useCallback(() => {
    if (stateRef.current !== 'off') setState('listening')
  }, [setState])

  useEffect(() => stop, [stop])

  return { state, start, stop, speak, interrupt, resumeListening }
}
