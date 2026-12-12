"""Index all persisted R2 objects for one completed Meeting MoM run."""
import json
import mimetypes
import os
import sys
import urllib.request
import urllib.error

import boto3


def is_review_only_status(status):
    return status.get("output_policy") == "TXT_ONLY_REVIEW_NOT_FOR_DOWNSTREAM"


def main():
    required = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "MEETING_ID")
    missing = [k for k in required if not os.environ.get(k)]
    if missing:
        raise SystemExit("Missing R2 artifact verification configuration: " + ", ".join(missing))
    s3 = boto3.client("s3", endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"], aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto")
    prefix = f"meetings/{os.environ['MEETING_ID']}/"
    status_obj = s3.get_object(Bucket=os.environ["R2_BUCKET"], Key=prefix + "PROCESSING_STATUS.json")
    status = json.loads(status_obj["Body"].read().decode("utf-8"))
    final_status = str(status.get("status") or status.get("stage") or "").upper()
    if final_status not in {"COMPLETED", "PARTIAL", "FAILED"}:
        raise SystemExit(f"Processor did not publish a terminal status to R2 (status={final_status or 'missing'}).")
    review_only = is_review_only_status(status)
    items, token = [], None
    while True:
        args = {"Bucket": os.environ["R2_BUCKET"], "Prefix": prefix}
        if token:
            args["ContinuationToken"] = token
        page = s3.list_objects_v2(**args)
        for obj in page.get("Contents", []):
            key = obj["Key"]
            relative = key[len(prefix):] if key.startswith(prefix) else ""
            if not relative or relative.startswith("BATCHES/") or relative.endswith("/"):
                continue
            if relative in {"PROCESSING_STATUS.json", "meeting_metadata.json"}:
                continue
            if review_only and (
                not relative.startswith("TRANSCRIPT/")
                or relative.split("/")[-1] not in {
                    "REVIEW ONLY - Timestamped Transcript.txt",
                    "PROCESSING QUALITY SUMMARY.txt",
                }
            ):
                continue
            items.append({"object_key": key, "byte_size": int(obj.get("Size", 0))})
        token = page.get("NextContinuationToken")
        if not token:
            break
    if review_only:
        required_review = {"REVIEW ONLY - Timestamped Transcript.txt", "PROCESSING QUALITY SUMMARY.txt"}
        present = {item["object_key"].split("/")[-1] for item in items}
        missing_review = required_review - present
        if missing_review:
            raise SystemExit("Review-only status is missing expected files: " + ", ".join(sorted(missing_review)))
    print(json.dumps({
        "meeting_id": os.environ["MEETING_ID"],
        "processor_status": final_status,
        "output_policy": status.get("output_policy", "standard"),
        "r2_objects_verified": len(items),
        "indexing": "deferred_to_authenticated_cloudflare_manifest_read",
        "review_only": review_only,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
