"""Shop OCR sidecar.

Implements the OCR contract the Go API expects:

    POST /ocr      multipart "image" -> {engine, version, ms, width, height, lines[]}
    GET  /healthz  -> {engine, ready}

The engine is chosen with OCR_ENGINE. Only text + boxes come out; all
receipt understanding happens in Go.
"""

import io
import os
import threading
import time

import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from PIL import Image, ImageOps

import tiling
from engines import load_engine
from telemetry import telemetry

ENGINE_NAME = os.environ.get("OCR_ENGINE", "ppocrv5")

app = FastAPI(title="shop-ocr")
_engine = None
_lock = threading.Lock()  # engines are not thread-safe; one image at a time


@app.on_event("startup")
def _load() -> None:
    global _engine
    telemetry.setup()
    _engine = load_engine(ENGINE_NAME)


@app.on_event("shutdown")
def _flush() -> None:
    telemetry.shutdown()


@app.get("/healthz")
def healthz():
    return {"engine": ENGINE_NAME, "ready": _engine is not None}


@app.post("/ocr")
async def ocr(request: Request, image: UploadFile = File(...)):
    with telemetry.request(request.headers):
        return await _recognize(image)


async def _recognize(image: UploadFile):
    if _engine is None:
        raise HTTPException(503, "engine loading")
    data = await image.read()
    with telemetry.step("ocr decode"):
        try:
            img = Image.open(io.BytesIO(data))
            img = ImageOps.exif_transpose(img).convert("RGB")
        except Exception as exc:  # noqa: BLE001 - surface any decode failure as 400
            raise HTTPException(400, f"cannot decode image: {exc}") from exc

    size = tiling.target_size(img.width, img.height)
    if size != img.size:
        img = img.resize(size, Image.LANCZOS)
    arr = np.asarray(img)
    tiles = tiling.plan_tiles(img.width, img.height)

    start = time.perf_counter()
    with telemetry.step("ocr recognize"), _lock:
        per_tile = [_engine.recognize(arr[y0:y1]) for y0, y1 in tiles]
    lines = tiling.merge(tiles, per_tile)
    ms = int((time.perf_counter() - start) * 1000)

    return {
        "engine": ENGINE_NAME,
        "version": _engine.version,
        "ms": ms,
        "width": img.width,
        "height": img.height,
        "tiles": len(tiles),
        "lines": lines,
    }
