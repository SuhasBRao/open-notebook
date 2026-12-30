"""Voice helpers for the chat box: speech-to-text and text-to-speech.

Both endpoints use the default STT/TTS models configured in Manage > Models,
so the voice loop works with whichever provider (e.g. the local Sarvam shim)
is set as default.
"""

import os
import tempfile
from typing import Optional

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from loguru import logger
from pydantic import BaseModel, Field

from open_notebook.ai.models import ModelManager

router = APIRouter()

MAX_AUDIO_BYTES = 25 * 1024 * 1024


class SpeakRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=5000)
    voice: Optional[str] = None
    language: Optional[str] = None


@router.post("/voice/transcribe")
async def transcribe(
    file: UploadFile = File(...), language: Optional[str] = Form(None)
):
    """Transcribe a short recorded clip with the default speech-to-text model."""
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty audio")
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio too large")
    model = await ModelManager().get_speech_to_text()
    if not model:
        raise HTTPException(
            status_code=400, detail="No default speech-to-text model configured"
        )
    suffix = os.path.splitext(file.filename or "")[1] or ".wav"
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    try:
        tmp.write(data)
        tmp.close()
        result = await model.atranscribe(audio_file=tmp.name, language=language or None)
        text = str(getattr(result, "text", result) or "").strip()
        return {"text": text}
    except Exception as e:
        logger.error(f"Voice transcription failed: {e}")
        raise HTTPException(status_code=502, detail="Transcription failed")
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


@router.post("/voice/speak")
async def speak(req: SpeakRequest):
    """Synthesize speech for one chunk of text with the default TTS model."""
    model = await ModelManager().get_text_to_speech()
    if not model:
        raise HTTPException(
            status_code=400, detail="No default text-to-speech model configured"
        )
    try:
        voice = req.voice or "alloy"
        if req.language:
            voice = f"{voice}@{req.language}"
        audio = await model.agenerate_speech(text=req.text, voice=voice)
    except Exception as e:
        logger.error(f"Voice synthesis failed: {e}")
        raise HTTPException(status_code=502, detail="Speech synthesis failed")
    return Response(
        content=audio.audio_data, media_type=audio.content_type or "audio/mpeg"
    )
