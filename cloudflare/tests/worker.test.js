import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";

test("health endpoint is public and reports R2 gateway", async () => {
  const response = await worker.fetch(new Request("https://mom.example/health"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {ok:true,service:"meeting-mom-r2-gateway",storage:"r2"});
});

test("admin link creation rejects requests without the admin secret", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/share-links", {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({})
  }), { DB: {} });
  assert.equal(response.status, 401);
});

test("unknown routes do not expose storage objects", async () => {
  const response = await worker.fetch(new Request("https://mom.example/anything"), {});
  assert.equal(response.status, 404);
});
