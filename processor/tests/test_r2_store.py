import unittest
from datetime import datetime, timezone
from unittest.mock import Mock

from processor.scripts.pipeline.r2_store import R2Store, FOLDER


class R2StoreTests(unittest.TestCase):
    def setUp(self):
        self.s3 = Mock()
        self.store = R2Store(self.s3, "meeting-mom-private")
        self.store._reserve = Mock()

    def test_list_children_maps_common_prefixes_and_objects(self):
        self.s3.list_objects_v2.return_value = {
            "CommonPrefixes": [{"Prefix": "meetings/abc/MOM/"}],
            "Contents": [{"Key": "meetings/abc/meeting_metadata.json", "Size": 25,
                          "LastModified": datetime(2026, 12, 1, tzinfo=timezone.utc)}]
        }
        result = self.store.list_children("meetings/abc/")
        self.assertEqual([x["name"] for x in result], ["MOM", "meeting_metadata.json"])
        self.assertEqual(result[0]["mimeType"], FOLDER)

    def test_folder_filter(self):
        self.s3.list_objects_v2.return_value = {
            "CommonPrefixes": [{"Prefix": "meetings/abc/AUDIO/"}],
            "Contents": [{"Key": "meetings/abc/meeting_metadata.json", "Size": 5}]
        }
        self.assertEqual([x["name"] for x in self.store.list_children("meetings/abc/", folders=True)], ["AUDIO"])
        self.assertEqual([x["name"] for x in self.store.list_children("meetings/abc/", folders=False)], ["meeting_metadata.json"])

    def test_upsert_text_writes_expected_key_and_mime(self):
        result = self.store.upsert_text("meetings/abc/", "PROCESSING_STATUS.json", "{}", "application/json")
        self.s3.put_object.assert_called_once_with(Bucket="meeting-mom-private", Key="meetings/abc/PROCESSING_STATUS.json", Body=b"{}", ContentType="application/json")
        self.assertEqual(result["id"], "meetings/abc/PROCESSING_STATUS.json")

    def test_ensure_folder_returns_prefix(self):
        self.assertEqual(self.store.ensure_folder("meetings/abc/", "MOM"), "meetings/abc/MOM/")
        self.s3.put_object.assert_called_once_with(Bucket="meeting-mom-private", Key="meetings/abc/MOM/", Body=b"")


if __name__ == "__main__":
    unittest.main()
