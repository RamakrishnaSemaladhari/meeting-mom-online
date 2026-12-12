import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import worker from "../worker.js";

// Regression guard: the portal page script is a classic <script>. A top-level `await`
// (or any other syntax error) makes the browser drop the WHOLE script, so no button works.
test("portal /app inline script compiles as a classic browser script", async () => {
  const res = await worker.fetch(new Request("https://mom.example/app"), { ACCESS_TEAM_DOMAIN: "t.example", ACCESS_AUD: "aud" }, { waitUntil() {} });
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length >= 1, "page has an inline script");
  for (const [i, src] of scripts.entries()) {
    assert.doesNotThrow(() => new vm.Script(src, { filename: `portal-inline-${i}.js` }), `inline script ${i} must be valid classic JavaScript`);
  }
});


test("guest tracking inline script compiles as a classic browser script", async () => {
  const token = "x".repeat(40);
  const DB = { prepare() { return { bind() { return this; }, async first() { return { meeting_id: "meeting-test" }; } }; } };
  const res = await worker.fetch(new Request("https://guest.example/track/" + token), { APP_MODE: "guest", DB });
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0], { filename: "guest-tracker-inline.js" }));
});


test("guest upload page multipart script compiles as a classic browser script", async () => {
  const token = "u".repeat(40);
  const DB = { prepare() { return { bind() { return this; }, async first() { return { token_hash: "test", expires_at: Date.now()+3600000, max_upload_bytes: 2*1024*1024*1024, max_uses: 1, used_count: 0, disabled: 0 }; } }; } };
  const res = await worker.fetch(new Request("https://guest.example/share/" + token), { APP_MODE: "guest", DB });
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /api\/multipart/);
  assert.doesNotThrow(() => new vm.Script(scripts[0], { filename: "guest-upload-inline.js" }));
});

test("custom /mom portal inline script compiles and prefixes API requests", async () => {
  const res = await worker.fetch(new Request("https://5checkmate.com/mom"), { ACCESS_TEAM_DOMAIN: "t.example", ACCESS_AUD: "aud" }, { waitUntil() {} });
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes("location.pathname==='/mom'"));
  assert.doesNotThrow(() => new vm.Script(scripts[0], { filename: "mom-route-inline.js" }));
});
