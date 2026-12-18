import unittest

from bson import ObjectId
from pydantic import ValidationError

from contract import CONTRACT, WorkspaceIndex


class ContractTests(unittest.TestCase):
    def test_workspace_fields(self):
        required = CONTRACT["collections"]["workspaceIndexes"]["required"]
        self.assertEqual(set(required), set(WorkspaceIndex.model_fields))
        data = dict(firmId=ObjectId(), clientId=ObjectId(), version=0)
        self.assertEqual(WorkspaceIndex.model_validate(data).version, 0)
        with self.assertRaises(ValidationError):
            WorkspaceIndex.model_validate({**data, "version": -1})
        with self.assertRaises(ValidationError):
            WorkspaceIndex.model_validate({**data, "clientId": str(data["clientId"])})
