"""Index all persisted R2 objects for one completed Meeting MoM run."""
import json
import mimetypes
import os
import sys
import urllib.request

import boto3


def main():
    required = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET",
                "MEETING_ID", "MEETING_MOM_GATEWAY", "MEETING_MOM_PROCESSOR_TOKEN")
    missing = [k for k in required if not os.environ.get(k)]
    if missing:
        raise SystemExit("Missing artifact-index configuration: " + ", ".join(missing))
    s3 = boto3.client("s3", endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"], aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto")
    prefix = f"meetings/{os.environ['MEETING_ID']}/"
    items, token = [], None
    while True:
        args = {"Bucket": os.environ["R2_BUCKET"], "Prefix": prefix}
        if token: args["ContinuationToken"] = token
        reserve = json.dumps({"class_a": 1, "class_b": 0}).encode()
        request = urllib.request.Request(os.environ["MEETING_MOM_GATEWAY"].rstrip("/") + "/internal/quota-reserve", data=reserve,
            headers={"content-type": "application/json", "authorization": "Bearer " + os.environ["MEETING_MOM_PROCESSOR_TOKEN"]}, method="POST")
        with urllib.request.urlopen(request, timeout=30) as response:
            if not json.loads(response.read().decode()).get("ok"):
                raise SystemExit("Free-tier R2 operation limit reached; artifact indexing stopped.")
        page = s3.list_objects_v2(**args)
        for obj in page.get("Contents", []):
            key = obj["Key"]
            if key.endswith("/"): continue
            name = key.rsplit("/", 1)[-1]
            mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
            items.append({"object_key": key, "display_name": name, "mime_type": mime,
                          "byte_size": int(obj.get("Size", 0)), "etag": str(obj.get("ETag", "")).strip('"')})
        token = page.get("NextContinuationToken")
        if not token: break
    payload = json.dumps({"meeting_id": os.environ["MEETING_ID"], "artifacts": items}).encode()
    req = urllib.request.Request(os.environ["MEETING_MOM_GATEWAY"].rstrip("/") + "/internal/index-artifacts",
        data=payload, headers={"content-type": "application/json", "authorization": "Bearer " + os.environ["MEETING_MOM_PROCESSOR_TOKEN"]}, method="POST")
    with urllib.request.urlopen(req, timeout=60) as response:
        result = json.loads(response.read().decode())
    print(json.dumps({"indexed": result.get("indexed", 0), "discovered": len(items)}))


if __name__ == "__main__":
    main()
