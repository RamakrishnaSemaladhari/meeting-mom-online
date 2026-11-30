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

test("session endpoints reject unauthenticated callers", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/session/me"), { DB: {} });
  assert.equal(response.status, 401);
});

test("external meeting references cannot be created without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/external-references", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({url:"https://drive.example/file/abc",title:"Prior meeting"})
  }), { DB: {} });
  assert.equal(response.status, 401);
});

test("export manifest cannot be enumerated without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/export/meeting-123/manifest"), { DB: {} });
  assert.equal(response.status, 401);
});

test("artifact download cannot be enumerated without an authenticated tenant", async () => {
  const response = await worker.fetch(new Request("https://mom.example/api/export-artifact/artifact-123"), { DB: {} });
  assert.equal(response.status, 401);
});
