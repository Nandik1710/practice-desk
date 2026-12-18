"""Read the same collection contract used by the API's MongoDB bootstrap."""

import json
from pathlib import Path

from bson import ObjectId
from pydantic import BaseModel, ConfigDict, Field


CONTRACT = json.loads((Path(__file__).resolve().parents[1] / "shared/collections.json").read_text())
if CONTRACT["version"] != 1:
    raise RuntimeError("Unsupported collection contract")


class WorkspaceIndex(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True, extra="forbid")
    firmId: ObjectId
    clientId: ObjectId
    version: int = Field(ge=0, strict=True)


def read_version(db, firm_id: ObjectId, client_id: ObjectId) -> int:
    data = db["workspaceIndexes"].find_one(
        {"firmId": firm_id, "clientId": client_id}, {"_id": 0}
    )
    if data is None:
        raise LookupError("Unknown workspace")
    return WorkspaceIndex.model_validate(data).version
