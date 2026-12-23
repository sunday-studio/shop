# One image per engine: docker build --build-arg OCR_ENGINE=tesseract ...
#
# The model weights are the same on every architecture, so the "models" stage downloads them on the build
# machine's own platform and the image copies them. PaddlePaddle segfaults when it runs on some arm64 server
# CPUs (seen on GitHub's Neoverse-N2 runners), so it must not run during a cross-platform build.
ARG OCR_ENGINE=ppocrv5

FROM --platform=$BUILDPLATFORM python:3.11-slim AS models
ARG OCR_ENGINE
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 curl \
 && if [ "$OCR_ENGINE" = "tesseract" ]; then \
      apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-nld tesseract-ocr-eng; \
    fi \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-*.txt ./
RUN if [ "$OCR_ENGINE" = "doctr" ]; then \
      pip install --no-cache-dir torch torchvision --index-url https://download.pytorch.org/whl/cpu; \
    fi \
 && pip install --no-cache-dir -r requirements-base.txt -r requirements-${OCR_ENGINE}.txt

ENV OCR_ENGINE=${OCR_ENGINE} \
    PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True \
    PYTHONUNBUFFERED=1

COPY engines.py warmup.py ./
RUN python warmup.py

FROM python:3.11-slim
ARG OCR_ENGINE
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 curl \
 && if [ "$OCR_ENGINE" = "tesseract" ]; then \
      apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-nld tesseract-ocr-eng; \
    fi \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-*.txt ./
RUN if [ "$OCR_ENGINE" = "doctr" ]; then \
      pip install --no-cache-dir torch torchvision --index-url https://download.pytorch.org/whl/cpu; \
    fi \
 && pip install --no-cache-dir -r requirements-base.txt -r requirements-${OCR_ENGINE}.txt

ENV OCR_ENGINE=${OCR_ENGINE} \
    PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True \
    PYTHONUNBUFFERED=1

COPY engines.py tiling.py warmup.py app.py telemetry.py test_tiling.py ./
# Weights are baked in so the container starts offline.
COPY --from=models /root /root

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD curl -fsS http://localhost:8000/healthz || exit 1
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
