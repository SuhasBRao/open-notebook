"""Local OpenAI-compatible shim for Open Notebook.

* /v1/chat/completions, /v1/models -> the local Copilot OpenAI wrapper. Unsupported
  sampling/token parameters that Open Notebook always sends (temperature,
  max_completion_tokens, ...) are stripped because the wrapper rejects them with 400.
* /v1/audio/transcriptions -> Sarvam speech-to-text.
* /v1/audio/speech -> Sarvam text-to-speech.
* /v1/embeddings -> Sarvam EmbeddingGemma 2 (adds the required task prefix).

Configuration (environment, normally from the git-ignored .env):
  COPILOT_WRAPPER_BASE_URL  default http://127.0.0.1:3100/v1
  COPILOT_WRAPPER_API_KEY   wrapper-only key
  SARVAM_API_KEY            required only for the audio routes
  SARVAM_STT_MODEL (saaras:v4), SARVAM_TTS_MODEL (bulbul:v4-flash),
  SARVAM_TTS_LANGUAGE (en-IN), SARVAM_TTS_SPEAKER (shubh_en_narration),
  SARVAM_EMBED_MODEL (embeddinggemma-2), SARVAM_EMBED_PREFIX (auto|query|document|none)
Run: python scripts/sarvam_openai_shim.py   (listens on 127.0.0.1:3200)
"""

import base64
import io
import os
import wave

import httpx
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse

WRAPPER_URL = os.getenv("COPILOT_WRAPPER_BASE_URL", "http://127.0.0.1:3100/v1").rstrip(
    "/"
)
SARVAM_URL = "https://api.sarvam.ai"
ALLOWED_CHAT_KEYS = {
    "model",
    "messages",
    "stream",
    "stream_options",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
}
STT_CLIP_SECONDS = 28  # Sarvam REST STT accepts at most 30 s per request
TTS_MAX_CHARS = 2500
QUERY_PREFIX = "task: search result | query: "
DOCUMENT_PREFIX = "title: none | text: "

app = FastAPI(title="Open Notebook -> Copilot wrapper / Sarvam shim")


def _wrapper_headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {os.getenv('COPILOT_WRAPPER_API_KEY', '')}"}


def _sarvam_headers() -> dict[str, str]:
    key = os.getenv("SARVAM_API_KEY")
    if not key:
        raise HTTPException(
            500, "SARVAM_API_KEY is not set in the shim's environment (.env)"
        )
    return {"api-subscription-key": key}


@app.get("/v1/models")
async def models():
    async with httpx.AsyncClient(timeout=30) as c:
        r = await c.get(f"{WRAPPER_URL}/models", headers=_wrapper_headers())
    return JSONResponse(r.json(), status_code=r.status_code)


@app.post("/v1/chat/completions")
async def chat(request: Request):
    body = {k: v for k, v in (await request.json()).items() if k in ALLOWED_CHAT_KEYS}
    # The wrapper serves one request at a time and buffers SSE, so read it fully.
    client = httpx.AsyncClient(timeout=600)
    req = client.build_request(
        "POST", f"{WRAPPER_URL}/chat/completions", json=body, headers=_wrapper_headers()
    )
    r = await client.send(req, stream=True)
    if r.status_code != 200 or not body.get("stream"):
        data = await r.aread()
        await client.aclose()
        return Response(data, status_code=r.status_code, media_type="application/json")

    async def gen():
        try:
            async for chunk in r.aiter_raw():
                yield chunk
        finally:
            await r.aclose()
            await client.aclose()

    return StreamingResponse(gen(), media_type="text/event-stream")


def _split_wav(data: bytes) -> list[bytes] | None:
    """Split a WAV into <=28 s clips; return None if not a WAV or already short."""
    try:
        with wave.open(io.BytesIO(data)) as w:
            rate, frames = w.getframerate(), w.getnframes()
            per = rate * STT_CLIP_SECONDS
            if frames <= per:
                return None
            params, clips = w.getparams(), []
            while True:
                chunk = w.readframes(per)
                if not chunk:
                    break
                buf = io.BytesIO()
                with wave.open(buf, "wb") as o:
                    o.setparams(params)
                    o.writeframes(chunk)
                clips.append(buf.getvalue())
            return clips
    except (wave.Error, EOFError):
        return None


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model: str = Form(""),
    language: str = Form(""),
    prompt: str = Form(""),
):
    headers = _sarvam_headers()
    data = await file.read()
    clips = _split_wav(data) or [data]
    lang = language
    if lang and "-" not in lang:
        lang = f"{lang}-IN"
    form = {
        "model": os.getenv("SARVAM_STT_MODEL", "saaras:v4"),
        "language_code": lang or "unknown",
    }
    texts = []
    async with httpx.AsyncClient(timeout=300) as c:
        for i, clip in enumerate(clips):
            files = {
                "file": (
                    file.filename or f"clip{i}.wav",
                    clip,
                    file.content_type or "audio/wav",
                )
            }
            r = await c.post(
                f"{SARVAM_URL}/speech-to-text", headers=headers, data=form, files=files
            )
            if r.status_code != 200:
                raise HTTPException(r.status_code, f"Sarvam STT error: {r.text[:500]}")
            texts.append(r.json().get("transcript", ""))
    return {"text": " ".join(t for t in texts if t)}


def _chunks(text: str) -> list[str]:
    out, cur = [], ""
    for sentence in text.replace("\n", " ").split(". "):
        piece = sentence if sentence.endswith(".") else sentence + "."
        while len(piece) > TTS_MAX_CHARS:
            out.append(piece[:TTS_MAX_CHARS])
            piece = piece[TTS_MAX_CHARS:]
        if len(cur) + len(piece) + 1 > TTS_MAX_CHARS:
            out.append(cur)
            cur = ""
        cur = f"{cur} {piece}".strip()
    if cur:
        out.append(cur)
    return out


@app.post("/v1/audio/speech")
async def speech(request: Request):
    headers = _sarvam_headers() | {"Content-Type": "application/json"}
    body = await request.json()
    speaker = body.get("voice")
    lang = os.getenv("SARVAM_TTS_LANGUAGE", "en-IN")
    if speaker and "@" in speaker:
        speaker, lang = speaker.split("@", 1)
    if not speaker or speaker in {"alloy", "echo", "fable", "onyx", "nova", "shimmer"}:
        speaker = os.getenv("SARVAM_TTS_SPEAKER", "shubh_en_narration")
    audio = b""
    async with httpx.AsyncClient(timeout=300) as c:
        for part in _chunks(body.get("input", "")):
            payload = {
                "text": part,
                "language_code": lang,
                "speaker": speaker,
                "model": os.getenv("SARVAM_TTS_MODEL", "bulbul:v4-flash"),
                "output_audio_codec": "mp3",
            }
            r = await c.post(
                f"{SARVAM_URL}/text-to-speech", headers=headers, json=payload
            )
            if r.status_code != 200:
                raise HTTPException(r.status_code, f"Sarvam TTS error: {r.text[:500]}")
            audio += b"".join(base64.b64decode(a) for a in r.json()["audios"])
    return Response(audio, media_type="audio/mpeg")


@app.post("/v1/embeddings")
async def embeddings(request: Request):
    """Sarvam EmbeddingGemma 2. It requires a task prefix, which Open Notebook does not
    send and cannot vary between documents and queries, so it is added here."""
    headers = _sarvam_headers() | {"Content-Type": "application/json"}
    body = await request.json()
    inputs = body.get("input", [])
    single = isinstance(inputs, str)
    texts = [inputs] if single else list(inputs)
    mode = os.getenv("SARVAM_EMBED_PREFIX", "auto").lower()
    if mode == "auto":
        # A lone short line is a search query; batches of chunks are documents.
        is_query = len(texts) == 1 and len(texts[0]) <= 300 and "\n" not in texts[0]
        mode = "query" if is_query else "document"
    prefix = {"query": QUERY_PREFIX, "document": DOCUMENT_PREFIX}.get(mode, "")
    payload = {
        "model": os.getenv("SARVAM_EMBED_MODEL", "embeddinggemma-2"),
        "input": [prefix + t for t in texts],
        "encoding_format": "float",
    }
    async with httpx.AsyncClient(timeout=300) as c:
        r = await c.post(f"{SARVAM_URL}/v2/embeddings", headers=headers, json=payload)
    if r.status_code != 200:
        raise HTTPException(r.status_code, f"Sarvam embeddings error: {r.text[:500]}")
    return JSONResponse(r.json())


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.getenv("SHIM_PORT", "3200")))
