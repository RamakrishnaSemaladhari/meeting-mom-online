#!/usr/bin/env python3
"""Read-only-by-default Google Drive preflight for Meeting MoM.

Required environment:
  GOOGLE_OAUTH_CLIENT_ID
  GOOGLE_OAUTH_CLIENT_SECRET
  GOOGLE_OAUTH_REFRESH_TOKEN
  MEETING_MOM_ROOT_FOLDER_ID

Optional:
  MEETING_MOM_AUDIO_FOLDER_ID
  MEETING_MOM_OUTPUT_FOLDER_ID
  DRIVE_PREFLIGHT_WRITE_TEST=true  # creates and permanently deletes one probe file
"""
import json
import os
import sys

from pipeline.drive_store import DriveStore, FOLDER
from pipeline.errors import MomError


def required(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required setting: {name}")
    return value


def get_meta(service, file_id):
    return service.files().get(
        fileId=file_id,
        fields="id,name,mimeType,parents,trashed",
        supportsAllDrives=True,
    ).execute()


def assert_inside_root(service, candidate_id, root_id):
    """Confirm candidate is root itself or a descendant, following parent IDs."""
    current = candidate_id
    visited = set()
    for _ in range(50):
        if current == root_id:
            return
        if current in visited:
            raise RuntimeError("Drive folder parent cycle detected.")
        visited.add(current)
        meta = get_meta(service, current)
        if meta.get("trashed"):
            raise RuntimeError(f"Folder {current} is in the trash.")
        parents = meta.get("parents") or []
        if not parents:
            raise RuntimeError(f"Folder {candidate_id} is not inside the configured root folder.")
        current = parents[0]
    raise RuntimeError("Folder hierarchy exceeded the 50-level safety limit.")


def main():
    root_id = required("MEETING_MOM_ROOT_FOLDER_ID")
    store = DriveStore.from_env()
    identity = store.identity()
    root = get_meta(store.svc, root_id)
    if root.get("mimeType") != FOLDER or root.get("trashed"):
        raise RuntimeError("Configured root ID is not an active Google Drive folder.")

    checked = []
    for env_name, label in (
        ("MEETING_MOM_AUDIO_FOLDER_ID", "audio"),
        ("MEETING_MOM_OUTPUT_FOLDER_ID", "output"),
    ):
        folder_id = os.environ.get(env_name, "").strip()
        if folder_id:
            meta = get_meta(store.svc, folder_id)
            if meta.get("mimeType") != FOLDER or meta.get("trashed"):
                raise RuntimeError(f"Configured {label} ID is not an active folder.")
            assert_inside_root(store.svc, folder_id, root_id)
            checked.append({"role": label, "name": meta.get("name"), "folder_access": "confirmed"})

    # Listing the root verifies read/list permission without changing Drive.
    root_children = store.list_children(root_id)
    result = {
        "status": "PASS",
        "identity": identity.get("emailAddress"),
        "root_folder": root.get("name"),
        "root_folder_id": root_id,
        "root_list_access": "confirmed",
        "checked_subfolders": checked,
        "write_test": "not requested",
    }

    if os.environ.get("DRIVE_PREFLIGHT_WRITE_TEST", "").lower() == "true":
        store.write_probe(root_id, label="preflight")
        result["write_test"] = "create and delete confirmed"

    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"status": "FAIL", "error": str(exc)}, indent=2), file=sys.stderr)
        sys.exit(1)
