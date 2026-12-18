"""Drive real consumer steps against the browser suite's disposable database."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from pymongo import MongoClient
from consumer import Consumer
from indexing import process

uri, mode = sys.argv[1:]
with MongoClient(uri) as client:
    db = client.get_default_database()
    assert db.name.startswith("desk_browser_")
    worker = Consumer(db, process)
    assert worker.once()
    if mode == "pause":
        original = worker.jobs.checkpoint
        def checkpoint(job, position, write):
            original(job, position, write)
            if position == 1:
                print("staged",flush=True)
                assert input() == "continue"
        worker.jobs.checkpoint = checkpoint
    assert worker.once()
