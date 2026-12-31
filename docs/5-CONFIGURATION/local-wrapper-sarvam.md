# Local Copilot wrapper + Sarvam (Windows)

Runs Open Notebook from source with chat served by a local Copilot OpenAI wrapper and speech by Sarvam.

```
UI :3001 -> API :5055 -> SurrealDB :8000
                  \-> shim :3200 -> Copilot wrapper :3100  (chat)
                                 \-> api.sarvam.ai          (STT / TTS / embeddings)
embeddings -> shim -> Sarvam EmbeddingGemma 2 (fallback: Ollama nomic-embed-text)
```

## Why a shim

- The wrapper rejects `temperature` / `max_completion_tokens`, which Open Notebook always sends; the shim strips them.
- Esperanto has no native Sarvam provider; Sarvam is reached through its `openai_compatible` STT/TTS mode (`/v1/audio/transcriptions`, `/v1/audio/speech`), which the shim translates.
- The wrapper has no `/v1/embeddings`, so the shim serves it from Sarvam's `embeddinggemma-2` (`POST /v2/embeddings`, 768 dimensions). That model needs a task prefix; Open Notebook can't send one, so the shim adds the document prefix to batches and the query prefix to a single short line (`SARVAM_EMBED_PREFIX=auto`, or force `query`/`document`/`none`).
- Fallback: a local Ollama model (`ollama pull nomic-embed-text`, Ollama credential, base URL `http://<host>:11434`).
- **Changing the embedding model requires re-embedding** (vector dimensions and spaces differ): after switching the default, run `POST /api/embeddings/rebuild` with `{"mode":"all"}` or use the Rebuild option in the UI.

## Setup

1. SurrealDB: `docker run -d --name on-surrealdb --user root --restart unless-stopped -p 127.0.0.1:8000:8000 -v on_surreal:/mydata surrealdb/surrealdb:v2 start --user root --pass root rocksdb:/mydata/db.db`
2. `uv sync` and `npm install` (in `frontend/`).
3. Git-ignored `.env` (see `.env.example`) plus `COPILOT_WRAPPER_API_KEY` (the wrapper's own key) and optionally `COPILOT_WRAPPER_BASE_URL`.
4. Set `SARVAM_API_KEY` as a user/system environment variable (or in `.env`). Never commit it.
5. `.\scripts\local-start.ps1` starts the API, worker, frontend, shim and (if down) the wrapper. `.\scripts\local-stop.ps1` stops them. Logs: `logs\`.
6. In Manage > Models, add an `openai_compatible` credential with base URL `http://127.0.0.1:3200/v1` for language, STT (`saaras:v4`) and TTS (`bulbul:v4-flash`, default speaker `shubh_en_narration`; v3 uses speaker `shubh`, so set `SARVAM_TTS_SPEAKER` if you switch) models, and an embedding model `embeddinggemma-2` on the same credential (or the Ollama fallback).

Optional shim variables: `SARVAM_STT_MODEL`, `SARVAM_TTS_MODEL`, `SARVAM_TTS_LANGUAGE` (default `en-IN`), `SARVAM_TTS_SPEAKER` (default `shubh_en_narration`, valid for `bulbul:v4-flash`).

## Limitations

- Sarvam REST STT accepts 30 s per request; only WAV input is split automatically. Longer non-WAV audio needs Sarvam's batch API (not implemented).
- OpenAI voice names map to the default Sarvam speaker; set a Sarvam speaker name as the voice to override. Podcast TTS is one language per run.
- The wrapper serves one request at a time and does not stream token by token.

## Voice conversation in the chat box

The chat composer has a microphone button and a voice settings button. Click the mic to start a hands-free loop: speak, pause (about 1.1 s of silence ends your turn), the clip is transcribed, sent as a normal chat message (same sources, context and citations as typed chat), and the answer is read aloud sentence by sentence so playback starts after the first sentence. Speaking while it talks interrupts it (barge-in). Click the mic again to end voice mode. Typed chat is unchanged.

Two engines are supported and persisted in `localStorage` (`open-notebook.voice-prefs`):

- **Browser (default, free):** Uses `speechSynthesis` for native-English output—preferring Edge `Online (Natural)` neural voices (`Aria`, `Jenny`, `Guy`, `Sonia`, `Ryan`) and listing all available English voices at runtime—and browser `SpeechRecognition` for listening (falls back to free **Local Whisper** automatically if unsupported or blocked, never to paid Sarvam).
- **Local Whisper (free, offline):** `scripts/sarvam_openai_shim.py` runs `faster-whisper` (`LOCAL_WHISPER_MODEL`, default `base` INT8 on CPU) on `/v1/audio/transcriptions` when `model` is `whisper-local` (or anything other than `saaras*`/`sarvam*`). The model (~145 MB) is downloaded lazily on the first non-browser transcription call and cached locally. Set `whisper-local` as the default `speech_to_text` model in Manage > Models so audio/video source ingestion also stays free.
- **Sarvam (opt-in):** Uses `POST /api/voice/transcribe` (`saaras:v4`) and `POST /api/voice/speak` (`bulbul:v4-flash`), with a Sarvam speaker and language selector (`speaker@language` forwarded by `scripts/sarvam_openai_shim.py`).

Capture, VAD, `SpeechRecognition` turn-taking, and sentence-chunked playback live in `frontend/src/lib/hooks/use-voice-chat.ts` (following OpenUltron's silence-based end-of-turn, sentence-chunked playback, and browser voice picking).

Realistic latency per turn: Browser STT/TTS is near-instant; Sarvam STT adds ~1-3 s and Sarvam TTS ~1-3 s to the first spoken sentence. Chat answer latency (non-streaming wrapper) is several seconds to tens of seconds. Use headphones, or expect the mic to hear the speakers (echo cancellation is requested but not perfect). Browsers need `http://localhost` (or HTTPS) for microphone access.

TinyASR (local STT) is not integrated: it needs a Rust toolchain, which is not installed here.

## Optional HTTPS `.localhost` URL with Portless

To open the UI at `https://open-notebook.localhost` instead of `http://localhost:3001`:

- Run `.\scripts\local-start.ps1 -Portless` or double-click `start-open-notebook-portless.bat`. Standard `.\scripts\local-start.ps1` / `start-open-notebook.bat` and `http://localhost:3001` continue to work unchanged.
- `.\scripts\local-stop.ps1` / `stop-open-notebook.bat` removes the alias and stops the Portless proxy.
- **First-run certificate trust:** Portless generates a local CA in `%USERPROFILE%\.portless` and attempts to add it to your Windows user trust store on first run (you may see a Windows certificate confirmation prompt). If your browser still warns, run `npx portless trust` inside `frontend\`.
- **Local-only:** Portless binds only to `127.0.0.1` / `::1` (loopback). `.localhost` stays on this machine and is not reachable from a phone or LAN.
- **OpenSSL:** `local-start.ps1 -Portless` automatically adds Git for Windows' `openssl.exe` (`C:\Program Files\Git\mingw64\bin`) to `PATH` if `openssl` is not already on `PATH`.