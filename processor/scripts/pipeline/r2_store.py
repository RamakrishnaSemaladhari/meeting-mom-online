"""S3-compatible Cloudflare R2 storage adapter.

It intentionally mirrors the DriveStore interface so the meeting processor
and its existing transcription/AI/DOCX pipeline remain unchanged.
"""
import os
from pathlib import Path

from .errors import MomError

FOLDER = "application/vnd.google-apps.folder"


class R2Store:
    def __init__(self, client, bucket):
        self.s3 = client
        self.bucket = bucket

    @classmethod
    def from_env(cls):
        required = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET")
        missing = [name for name in required if not os.environ.get(name, "").strip()]
        if missing:
            raise MomError("MOM-002", "Missing R2 configuration: " + ", ".join(missing))
        try:
            import boto3
            client = boto3.client(
                "s3",
                endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
                aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
                aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
                region_name="auto",
            )
            return cls(client, os.environ["R2_BUCKET"])
        except MomError:
            raise
        except Exception as exc:
            raise MomError("MOM-002", f"Could not initialize Cloudflare R2 client: {exc}")

    @staticmethod
    def _prefix(value):
        value = str(value or "")
        return value if not value or value.endswith("/") else value + "/"

    @staticmethod
    def _name(key):
        return key.rstrip("/").split("/")[-1]

    def _reserve(self, class_a=0, class_b=0):
        import json
        import urllib.request
        gateway = os.environ.get("MEETING_MOM_GATEWAY", "").rstrip("/")
        token = os.environ.get("MEETING_MOM_PROCESSOR_TOKEN", "")
        if not gateway or not token:
            raise MomError("MOM-002", "Free-tier quota monitor credentials are missing; R2 processing is paused.")
        payload = json.dumps({"class_a": class_a, "class_b": class_b}).encode("utf-8")
        req = urllib.request.Request(gateway + "/internal/quota-reserve", data=payload,
            headers={"content-type": "application/json", "authorization": "Bearer " + token}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                result = json.loads(response.read().decode("utf-8"))
            if not result.get("ok"):
                raise MomError("MOM-002", result.get("error", "Free-tier quota limit reached; processing paused."))
        except MomError:
            raise
        except urllib.error.HTTPError as exc:
            # Preserve the gateway's response body (without credentials) so 401/403/429/503
            # failures can be diagnosed from the Actions log instead of being collapsed to
            # the generic urllib "HTTP Error" message.
            try:
                detail = exc.read(512).decode("utf-8", errors="replace").replace("\\r", " ").replace("\\n", " ")[:400]
            except Exception:
                detail = ""
            suffix = f": {detail}" if detail else f": {exc.reason}"
            raise MomError("MOM-002", f"Free-tier quota monitor returned HTTP {exc.code}{suffix}")
        except Exception as exc:
            raise MomError("MOM-002", f"Free-tier quota monitor unavailable; R2 processing paused: {exc}")

    def identity(self):
        return {"storage": "cloudflare_r2", "bucket": self.bucket}

    def list_children(self, parent_id, name=None, folders=None):
        prefix = self._prefix(parent_id)
        files, token = [], None
        try:
            while True:
                args = {"Bucket": self.bucket, "Prefix": prefix, "Delimiter": "/"}
                if token:
                    args["ContinuationToken"] = token
                self._reserve(class_a=1)
                response = self.s3.list_objects_v2(**args)
                if folders is not False:
                    for item in response.get("CommonPrefixes", []):
                        key = item["Prefix"]
                        child = {"id": key, "name": self._name(key), "mimeType": FOLDER,
                                 "size": 0, "parents": [prefix], "trashed": False}
                        if not name or child["name"] == name:
                            files.append(child)
                if folders is not True:
                    for item in response.get("Contents", []):
                        key = item["Key"]
                        if key == prefix or key.endswith("/"):
                            continue
                        child = {"id": key, "name": self._name(key), "mimeType": "application/octet-stream",
                                 "size": item.get("Size", 0), "createdTime": item.get("LastModified").isoformat() if item.get("LastModified") else "",
                                 "modifiedTime": item.get("LastModified").isoformat() if item.get("LastModified") else "",
                                 "parents": [prefix], "trashed": False}
                        if not name or child["name"] == name:
                            files.append(child)
                token = response.get("NextContinuationToken")
                if not token:
                    return files
        except Exception as exc:
            raise MomError("MOM-002", f"R2 listing failed: {exc}")

    def find_one(self, parent_id, name):
        found = self.list_children(parent_id, name=name)
        return found[0] if found else None

    def ensure_folder(self, parent_id, name):
        prefix = self._prefix(parent_id) + name.strip("/") + "/"
        try:
            self._reserve(class_a=1)
            self.s3.put_object(Bucket=self.bucket, Key=prefix, Body=b"")
            return prefix
        except Exception as exc:
            raise MomError("MOM-002", f"Could not create R2 folder {name}: {exc}")

    def get_meta(self, file_id):
        key = str(file_id)
        try:
            self._reserve(class_b=1)
            response = self.s3.head_object(Bucket=self.bucket, Key=key)
            return {"id": key, "name": self._name(key), "mimeType": response.get("ContentType", "application/octet-stream"),
                    "size": response.get("ContentLength", 0), "createdTime": response.get("LastModified").isoformat() if response.get("LastModified") else "",
                    "modifiedTime": response.get("LastModified").isoformat() if response.get("LastModified") else "",
                    "parents": [key.rsplit("/",1)[0]+"/" if "/" in key else ""], "trashed": False}
        except Exception as exc:
            raise MomError("MOM-001", f"R2 object {key} could not be read: {exc}")

    def download(self, file_id, destination):
        try:
            Path(destination).parent.mkdir(parents=True, exist_ok=True)
            self._reserve(class_b=1)
            self.s3.download_file(self.bucket, str(file_id), str(destination))
        except Exception as exc:
            raise MomError("MOM-002", f"R2 download failed: {exc}")

    def read_bytes(self, file_id):
        try:
            self._reserve(class_b=1)
            return self.s3.get_object(Bucket=self.bucket, Key=str(file_id))["Body"].read()
        except Exception as exc:
            raise MomError("MOM-002", f"R2 read failed: {exc}")

    def read_json(self, parent_id, name):
        import json
        meta = self.find_one(parent_id, name)
        if not meta:
            raise MomError("MOM-002", f"{name} was not found in the R2 prefix.")
        return json.loads(self.read_bytes(meta["id"]).decode("utf-8"))

    def _upsert(self, parent_id, name, body, mime):
        key = self._prefix(parent_id) + name
        try:
            self._reserve(class_a=1)
            self.s3.put_object(Bucket=self.bucket, Key=key, Body=body, ContentType=mime)
            return {"id": key, "name": name, "webViewLink": ""}
        except Exception as exc:
            raise MomError("MOM-013", f"R2 upload of {name} failed: {exc}")

    def upsert_text(self, parent_id, name, text, mime="text/plain"):
        return self._upsert(parent_id, name, text.encode("utf-8"), mime)

    def upsert_file(self, parent_id, name, path, mime):
        key = self._prefix(parent_id) + name
        try:
            self._reserve(class_a=16)
            self.s3.upload_file(str(Path(path)), self.bucket, key, ExtraArgs={"ContentType": mime})
            return {"id": key, "name": name, "webViewLink": ""}
        except Exception as exc:
            raise MomError("MOM-013", f"R2 upload of {name} failed: {exc}")


def create_store():
    backend = os.environ.get("STORAGE_BACKEND", "google_drive").strip().lower()
    if backend == "r2":
        return R2Store.from_env()
    if backend in ("google_drive", "drive", ""):
        from .drive_store import DriveStore
        return DriveStore.from_env()
    raise MomError("MOM-002", f"Unsupported STORAGE_BACKEND: {backend}")
