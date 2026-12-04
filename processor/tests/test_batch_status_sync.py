import json
import os
import unittest
from unittest.mock import patch

from processor.scripts.pipeline.parallel_batch import write_batch_status


class MemoryStore:
    def __init__(self):
        self.objects = {}

    def upsert_text(self, folder, name, value, mime="text/plain"):
        self.objects[(folder, name)] = value
        return {"id": f"{folder}/{name}"}

    def find_one(self, folder, name):
        if (folder, name) not in self.objects:
            return None
        return {"id": f"{folder}/{name}"}

    def read_bytes(self, object_id):
        folder, name = object_id.rsplit("/", 1)
        return self.objects[(folder, name)].encode("utf-8")

    def read_json(self, folder, name):
        return json.loads(self.objects[(folder, name)])


class BatchStatusSyncTests(unittest.TestCase):
    def setUp(self):
        self.store = MemoryStore()
        self.store.upsert_text("meetings/test12345/", "PROCESSING_STATUS.json", json.dumps({
            "meeting_id": "test12345", "status": "PROCESSING", "stage": "SPLITTING",
            "progress_percent": 18, "github_run_id": "200"
        }), "application/json")
        self.env = patch.dict(os.environ, {
            "MEETING_ID": "test12345",
            "MEETING_FOLDER_ID": "meetings/test12345/",
            "MEETING_DURATION_SECONDS": "600",
            "GITHUB_RUN_ID": "200",
            "GITHUB_REPOSITORY": "owner/repo",
            "GITHUB_SERVER_URL": "https://github.com",
        })
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_worker_transition_updates_root_portal_status(self):
        write_batch_status(self.store, "meetings/test12345/BATCHES/", 1, 1,
                           "TRANSCRIBING", "Whisper transcription", 0, 600)
        root = self.store.read_json("meetings/test12345/", "PROCESSING_STATUS.json")
        self.assertEqual(root["status"], "PROCESSING")
        self.assertEqual(root["stage"], "TRANSCRIBING")
        self.assertEqual(root["current_stage"], "batch_001_transcribing")
        self.assertEqual(root["github_run_id"], "200")
        self.assertIn("Whisper transcription", root["message"])

    def test_completed_batch_advances_root_progress(self):
        write_batch_status(self.store, "meetings/test12345/BATCHES/", 1, 1,
                           "COMPLETED", "Batch complete", 0, 600)
        root = self.store.read_json("meetings/test12345/", "PROCESSING_STATUS.json")
        self.assertEqual(root["batch_index"], 1)
        self.assertEqual(root["progress_percent"], 70)
        self.assertEqual(root["status"], "PROCESSING")

    def test_stale_worker_cannot_overwrite_newer_run(self):
        self.store.upsert_text("meetings/test12345/", "PROCESSING_STATUS.json", json.dumps({
            "meeting_id": "test12345", "status": "PROCESSING", "stage": "TRANSCRIBING",
            "progress_percent": 42, "github_run_id": "300"
        }), "application/json")
        write_batch_status(self.store, "meetings/test12345/BATCHES/", 1, 1,
                           "COMPLETED", "Old worker", 0, 600)
        root = self.store.read_json("meetings/test12345/", "PROCESSING_STATUS.json")
        self.assertEqual(root["github_run_id"], "300")
        self.assertEqual(root["progress_percent"], 42)


if __name__ == "__main__":
    unittest.main()
