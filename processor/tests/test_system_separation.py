import io
import os
import tempfile
import unittest
from pathlib import Path

from processor.scripts.pipeline.drive_store import select_audio
from processor.scripts.pipeline.r2_store import R2Store
from processor.scripts.index_r2_artifacts import is_review_only_status

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"


class MemoryS3:
    def __init__(self, objects):
        self.objects = dict(objects)

    def list_objects_v2(self, Bucket, Prefix, Delimiter, **_):
        keys = [k for k in self.objects if k.startswith(Prefix)]
        direct = [k for k in keys if Delimiter not in k[len(Prefix):]]
        folders = sorted({Prefix + k[len(Prefix):].split("/")[0] + "/" for k in keys if k not in direct})
        return {"Contents": [{"Key": k, "Size": len(self.objects[k])} for k in direct],
                "CommonPrefixes": [{"Prefix": p} for p in folders]}

    def head_object(self, Bucket, Key):
        return {"ContentLength": len(self.objects[Key])}

    def download_file(self, Bucket, Key, destination):
        Path(destination).write_bytes(self.objects[Key])

    def get_object(self, Bucket, Key):
        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, **_):
        self.objects[Key] = Body


class SeparationTests(unittest.TestCase):
    def test_review_only_audio_result_is_not_sent_to_artifact_index_gateway(self):
        self.assertTrue(is_review_only_status({"output_policy": "TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM"}))
        self.assertFalse(is_review_only_status({"status": "COMPLETED"}))
    def test_drive_workflow_is_drive_only(self):
        text = (WORKFLOWS / "meeting-mom.yml").read_text()
        self.assertIn("types: [meeting-ready]", text)
        self.assertIn("STORAGE_BACKEND: google_drive", text)
        for forbidden in ("R2_", "MEETING_MOM_GATEWAY", "client_payload.storage_backend", "index_r2_artifacts"):
            self.assertNotIn(forbidden, text)

    def test_r2_workflow_is_r2_only(self):
        text = (WORKFLOWS / "meeting-mom-r2.yml").read_text()
        self.assertIn("types: [meeting-ready-r2]", text)
        self.assertIn("STORAGE_BACKEND: r2", text)
        self.assertNotIn("GOOGLE_", text)
        self.assertIn("-v3-r2", text)

    def test_r2_adapter_reads_exact_audio_and_writes_root_status(self):
        prefix = "meetings/m_12345678/"
        s3 = MemoryS3({prefix + "AUDIO/a.wav": b"RIFF", "meetings/other/AUDIO/a.wav": b"WRONG"})
        store = R2Store(s3, "test")
        audio, _ = select_audio(store, prefix + "AUDIO/", prefix + "AUDIO/a.wav", strict=True)
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "a.wav")
            store.download(audio["id"], target)
            self.assertEqual(Path(target).read_bytes(), b"RIFF")
        store.upsert_text(prefix, "PROCESSING_STATUS.json", '{"status":"PROCESSING"}', "application/json")
        self.assertEqual(store.read_json(prefix, "PROCESSING_STATUS.json"), {"status": "PROCESSING"})


if __name__ == "__main__":
    unittest.main()
