FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app/worker
ENV OMP_THREAD_LIMIT=1 OPENBLAS_NUM_THREADS=1
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-osd libglib2.0-0 && rm -rf /var/lib/apt/lists/*
COPY worker/requirements.lock .
RUN python -m pip install --no-cache-dir --disable-pip-version-check --require-hashes -r requirements.lock
COPY worker/main.py worker/contract.py worker/consumer.py worker/indexing.py ./
COPY worker/digital.py worker/finance.py worker/page_contract.py ./
COPY worker/scan.py worker/ocr.py worker/vision.py ./
COPY shared/collections.json /app/shared/collections.json
COPY worker/tests/ tests/
USER 10001
RUN python -m unittest discover -s tests -v
EXPOSE 8000
CMD ["python", "main.py"]
