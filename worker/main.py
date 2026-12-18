"""Process health and replica-set readiness for the document worker."""

import os
import hmac
from threading import Thread
from consumer import Consumer
from indexing import process
from contextlib import asynccontextmanager

import uvicorn
from pathlib import Path

from dotenv import dotenv_values
from fastapi import FastAPI, Response, Request
from pymongo import MongoClient
from pymongo.errors import PyMongoError


def read_config(env):
    uri = env.get("MONGODB_URI", "")
    if not uri.startswith(("mongodb://", "mongodb+srv://")) or any(c.isspace() for c in uri):
        raise ValueError("Missing or invalid MONGODB_URI")
    port = env.get("PORT", "8000")
    if not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise ValueError("Invalid PORT")
    return uri, int(port)


def create_app(client, secret=""):
    consumer = Consumer(client.get_default_database(), process)
    @asynccontextmanager
    async def lifespan(_app):
        thread = Thread(target=consumer.run, daemon=True)
        thread.start()
        try:
            yield
        finally:
            consumer.stop.set()
            consumer.wake.set()
            thread.join(timeout=3)
            client.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.post("/wake")
    async def wake(request: Request):
        auth = request.headers.get("authorization", "").encode()
        if not secret or not hmac.compare_digest(auth, ("Bearer " + secret).encode()):
            return Response(status_code=401)
        if request.query_params:
            return Response(status_code=400)
        async for chunk in request.stream():
            if chunk:
                return Response(status_code=400)
        consumer.wake.set()
        return Response(status_code=202)

    @app.get("/health")
    def health(response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"status": "alive"}

    @app.get("/ready")
    def ready(response: Response):
        response.headers["Cache-Control"] = "no-store"
        try:
            hello = client.admin.command("hello")
            if hello.get("setName") and hello.get("isWritablePrimary"):
                return {"status": "ready"}
        except PyMongoError:
            pass
        response.status_code = 503
        return {"status": "unavailable"}

    return app


if __name__ == "__main__":
    config = {**dotenv_values(Path(__file__).resolve().parents[1] / ".env"), **os.environ}
    for name in ("GEMINI_API_KEY", "GEMINI_MODEL", "VISION_PAGE_LIMIT"):
        if config.get(name):
            os.environ[name] = config[name]
    try:
        uri, port = read_config(config)
        secret = config.get("WORKER_WAKE_SECRET") or ""
        if len(secret) < 32:
            raise ValueError()
        mongo = MongoClient(uri, connect=False, serverSelectionTimeoutMS=2000,
                            connectTimeoutMS=2000, timeoutMS=2500, maxPoolSize=5)
    except (ValueError, PyMongoError):
        raise SystemExit("Invalid worker configuration. Check MONGODB_URI, PORT and WORKER_WAKE_SECRET.") from None
    uvicorn.run(create_app(mongo, secret), host="0.0.0.0", port=port, access_log=False)
