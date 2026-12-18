"""P06 offline coverage. Never connect to a model or a database."""
import os
import subprocess
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

import numpy as np
from pydantic import ValidationError

from ocr import prepare, process_page, project
from page_contract import Page
from scan import orientation
from scan import tesseract, reread_ids
from time import monotonic
from vision import Reading, Vision, request_reading


def sample():
    return Page(documentId="a"*24, pageNo=1, width=200, height=100, method="ocr_pending",
                transcription="", layout=[], fields={}, rows=[], warnings=[], ocrRegions=[(0,0,200,100)])


def scan():
    return dict(words=[["Printed",1,1,40,10,96], ["total:",43,1,69,10,90],
                       ["25.00",76,1,100,10,99]],
                width=200, height=100, inverse=np.eye(3).tolist(), rotation=0, skew=0,
                ink=[[10,35,90,50]], image=None)


class OcrTests(unittest.TestCase):
    @patch("scan.tesseract", side_effect=subprocess.TimeoutExpired("tesseract", 1))
    @patch("scan.decode")
    def test_slow_orientation_preserves_image_only_with_consent(self, decode, tess):
        from scan import inspect
        image = np.full((200, 300, 3), 255, dtype=np.uint8)
        image[20:28, 40:230] = 0
        decode.return_value = image, np.eye(3)
        result = inspect(b"", 0, 300, 200, True)
        self.assertEqual(result["words"], [])
        self.assertTrue(result["image"])
        self.assertEqual(result["rotation"], 0)
        with self.assertRaises(subprocess.TimeoutExpired):
            inspect(b"", 0, 300, 200, False)

    @patch("scan.subprocess.run")
    def test_numeric_prefix_requires_agreement_and_label(self, run):
        words = [["GSTIN",1,1,20,10,92],["OZABCDE1234A1ZX",25,1,175,10,70]]
        gray = np.zeros((20,200),dtype=np.uint8)
        run.side_effect = [Mock(stdout=b"02"),Mock(stdout=b"07")]
        self.assertEqual(reread_ids(words,gray,monotonic()+10),{})
        run.side_effect = [Mock(stdout=b"02"),Mock(stdout=b"02")]
        self.assertEqual(reread_ids(words[1:],gray,monotonic()+10),{})
        self.assertEqual(reread_ids(words,gray,monotonic()+10),{"02ABCDE1234A1ZX":"OZABCDE1234A1ZX"})
        self.assertEqual(words[1][0],"02ABCDE1234A1ZX")

    def test_clockwise_maps_to_original(self):
        inverse = np.linalg.inv(orientation(6,200,100))
        self.assertEqual(project([10,20,30,120],inverse,200,100),(20,70,120,90))

    @patch.dict(os.environ, {"GEMINI_API_KEY":"unused"})
    @patch("vision.request_reading")
    def test_no_consent(self, request):
        page = sample()
        self.assertIsNone(process_page(page, scan(), Vision({},Mock())))
        request.assert_not_called()
        self.assertEqual(page.method, "tesseract")
        self.assertEqual(page.fields["total"].raw,"25.00")
        self.assertTrue(any(w.anchor.quote == "[unverified ink]" for w in page.warnings))
        Page.model_validate(page.model_dump())

    @patch("ocr.subprocess.run", side_effect=subprocess.TimeoutExpired("tesseract",30))
    def test_timeout(self, run):
        with self.assertRaises(subprocess.TimeoutExpired):
            tesseract(np.zeros((32,32), dtype=np.uint8),6,monotonic()+30)
        page = sample()
        result = prepare(b"input",page,False)
        self.assertEqual(process_page(page,result,Mock()),"timeout")
        self.assertEqual(page.method,"unreadable")
        self.assertNotIn("GEMINI_API_KEY",run.call_args.kwargs["env"])
        Page.model_validate(page.model_dump())

    @patch.dict(os.environ, {"GEMINI_API_KEY":"fake","VISION_PAGE_LIMIT":"2"})
    @patch("vision.time.sleep")
    @patch("vision.request_reading",side_effect=[(None,"transient",0),(None,"quota",0)])
    def test_transient_retry_is_bounded(self, request, sleep):
        vision = Vision({"visionAllowed":True},Mock())
        self.assertEqual(vision.read("YQ==")[1],"quota")
        self.assertEqual(vision.read("YQ==")[1],"quota")
        self.assertEqual(request.call_count,2)
        self.assertEqual(vision.remaining,0)
        sleep.assert_called_once()

    def test_quota(self):
        opener = Mock()
        opener.open.side_effect = HTTPError("https://example.invalid",429,"quota",{},None)
        response = request_reading("YQ==","dummy","gemini-test",opener=opener)
        self.assertEqual(response,(None,"quota",0))
        vision = Mock()
        vision.read.return_value = response
        vision.model = "gemini-test"
        page = sample()
        self.assertIsNone(process_page(page,scan(),vision))
        self.assertEqual(page.scan.visionStatus,"quota")
        empty = sample()
        self.assertEqual(process_page(empty,{**scan(),"words":[]},vision),"quota")
        self.assertEqual(empty.method,"unreadable")

    @patch.dict(os.environ, {"GEMINI_API_KEY":"dummy","VISION_PAGE_LIMIT":"2"})
    @patch("vision.request_reading", return_value=(None,"invalid",19))
    def test_attempt_cap_survives_retry(self, request):
        vision = Vision({"visionAllowed":True,"visionCalls":1},Mock())
        self.assertEqual(vision.read("YQ==")[2],19)
        self.assertEqual(vision.read("YQ==")[1],"limit")
        request.assert_called_once()

    def test_reject_unsubstantiated_cells_and_bad_box(self):
        row = dict(kind="register", text="Parcel 5 hold", cells=["Parcel","6","hold",""],
                   box=[10,10,30,40], uncertain=False)
        with self.assertRaises(ValidationError):
            Reading(lines=[row])
        with self.assertRaises(ValidationError):
            Reading(lines=[{**row,"cells":["Parcel","5","hold",""],"box":[1,1,1001,4]}])

    def test_typed_register_and_uncertainty(self):
        page = sample()
        reading = Reading(lines=[
            dict(kind="register",text="Parcel 5 hold",cells=["Parcel","5","hold",""],
                 box=[100,10,200,900],uncertain=False),
            dict(kind="unclear",text="[illegible]",cells=[],box=[250,10,300,200],uncertain=True)])
        vision = Mock(model="gemini-test")
        vision.read.return_value = reading,"ok",45
        self.assertIsNone(process_page(page,{**scan(),"words":[]},vision))
        self.assertEqual(page.rows[0].cells["quantity"].number,5)
        self.assertEqual(page.warnings[0].anchor.quote,"[illegible]")
        Page.model_validate(page.model_dump())

    def test_annotations_do_not_change_printed_totals(self):
        page = sample()
        result = scan()
        result["words"] += [[s,x,y,x+18,y+7,96] for y,row in [
            (15,["Description","Qty","Rate","Amount"]), (25,["Boxes","5","5.00","25.00"])]
            for x,s in zip([2,65,110,155],row)]
        vision = Mock(model="gemini-test")
        vision.read.return_value = Reading(lines=[dict(kind="note",text="Total: 99.00",cells=[],
            box=[400,50,500,600],uncertain=False)]),"ok",45
        self.assertIsNone(process_page(page,result,vision))
        vision.read.assert_called_once_with(None,notes_only=True)
        self.assertEqual(page.fields["total"].raw,"25.00")
        self.assertIn("Total: 99.00",page.transcription)
        self.assertEqual(len(page.rows),1)
        Page.model_validate(page.model_dump())
