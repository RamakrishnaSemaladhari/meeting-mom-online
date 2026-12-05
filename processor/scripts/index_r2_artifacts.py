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
    required = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET",
                "MEETING_ID", "MEETING_MOM_GATEWAY", "MEETING_MOM_PROCESSOR_TOKEN")
    missing = [k for k in required if not os.environ.get(k)]
    if missing:
        raise SystemExit("Missing artifact-index configuration: " + ", ".join(missing))
    s3 = boto3.client("s3", endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"], aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto")
    prefix = f"meetings/{os.environ['MEETING_ID']}/"
    # A quality-rejected/partial meeting must expose only its two human-review TXT files.
    status_obj = s3.get_object(Bucket=os.environ["R2_BUCKET"], Key=prefix + "PROCESSING_STATUS.json")
    status = json.loads(status_obj["Body"].read().decode("utf-8"))
    txt_only_review = is_review_only_status(status)
    if txt_only_review:
        # A rejected transcript is deliberately not an exportable meeting result.
        # Do not call the authenticated Worker indexing route for review-only TXT
        # files; this avoids turning an expected quality rejection into a second,
        # unrelated Cloudflare gateway failure.
        print(json.dumps({
            "indexed": 0, "discovered": 0, "skipped": True,
            "reason": "transcript quality gate rejected one or more audio windows; review-only outputs are not indexed"
        }))
        return
    review_names = {"REVIEW ONLY - Timestamped Transcript.txt", "PROCESSING QUALITY SUMMARY.txt"}
    items, token = [], None
    while True:
        args = {"Bucket": os.environ["R2_BUCKET"], "Prefix": prefix}
        if token: args["ContinuationToken"] = token
        page = s3.list_objects_v2(**args)
        for obj in page.get("Contents", []):
            key = obj["Key"]
            if key.endswith("/"): continue
            name = key.rsplit("/", 1)[-1]
            if txt_only_review and not ("/TRANSCRIPT/" in key and name in review_names):
                continue
            mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
            items.append({"object_key": key, "display_name": name, "mime_type": mime,
                          "byte_size": int(obj.get("Size", 0)), "etag": str(obj.get("ETag", "")).strip('"')})
        token = page.get("NextContinuationToken")
        if not token: break
    payload = json.dumps({"meeting_id": os.environ["MEETING_ID"], "artifacts": items}).encode()
    req = urllib.request.Request(os.environ["MEETING_MOM_GATEWAY"].rstrip("/") + "/internal/index-artifacts",
        data=payload, headers={"content-type": "application/json", "authorization": "Bearer " + os.environ["MEETING_MOM_PROCESSOR_TOKEN"]}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            response_body = response.read().decode("utf-8", errors="replace")
            result = json.loads(response_body)
            print(json.dumps({"indexed": result.get("indexed", 0), "discovered": len(items),
                              "http_status": response.status}))
    except urllib.error.HTTPError as exc:
        # Preserve the actual gateway diagnostic. Never print request headers or credentials.
        detail = exc.read().decode("utf-8", errors="replace")[:2000]
        raise SystemExit(
            f"Artifact index gateway rejected the request: HTTP {exc.code}; "
            f"response={detail or exc.reason}"
        ) from None
    except urllib.error.URLError as exc:
        raise SystemExit(f"Artifact index gateway is unreachable: {exc.reason}") from None


if __name__ == "__main__":
    main()
