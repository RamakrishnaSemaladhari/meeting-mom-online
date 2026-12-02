const enc = new TextEncoder();
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/") + "=".repeat((4-s.length%4)%4)), c => c.charCodeAt(0));
const decode = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));
const hash = async (s) => {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
};
let jwksCache = { expires: 0, keys: [] };

async function accessKey(env, kid) {
  const domain = String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//,"").replace(/\/$/,"");
  if (!domain || !env.ACCESS_AUD) throw new Error("Cloudflare Access is not configured.");
  if (jwksCache.expires < Date.now()) {
    const r = await fetch("https://" + domain + "/cdn-cgi/access/certs");
    if (!r.ok) throw new Error("Could not retrieve Cloudflare Access signing keys.");
    const data = await r.json();
    jwksCache = { keys: data.keys || [], expires: Date.now() + 5 * 60 * 1000 };
  }
  const key = jwksCache.keys.find(k => k.kid === kid && k.kty === "RSA");
  if (!key) throw new Error("Cloudflare Access signing key was not found.");
  return crypto.subtle.importKey("jwk", key, { name:"RSASSA-PKCS1-v1_5", hash:"SHA-256" }, false, ["verify"]);
}

export async function verifyAccessAssertion(request, env) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || "";
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Cloudflare Access authentication is required.");
  const header = decode(parts[0]), claims = decode(parts[1]);
  const domain = String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//,"").replace(/\/$/,"");
  const issuer = "https://" + domain;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (header.alg !== "RS256" || claims.iss !== issuer || !aud.includes(env.ACCESS_AUD) ||
      !claims.sub || !claims.email ||
      !Number.isFinite(claims.exp) || claims.exp <= Math.floor(Date.now()/1000)) {
    throw new Error("Cloudflare Access identity assertion is invalid or expired.");
  }
  const key = await accessKey(env, header.kid);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("Cloudflare Access signature validation failed.");
  return { subject: String(claims.sub), email: String(claims.email).toLowerCase(), name: String(claims.name || "") };
}

export async function createApplicationSession(env, identity) {
  const now = Date.now();
  const subjectHash = await hash(identity.subject);
  const userHash = await hash("access-sub:" + identity.subject);
  let user = await env.DB.prepare(
    "SELECT u.user_id,u.disabled FROM app_user_identities i JOIN app_users u ON u.user_id=i.user_id WHERE i.identity_hash=?"
  ).bind(subjectHash).first();
  if (!user) {
    const insert = await env.DB.prepare(
      "INSERT INTO app_users (user_id, access_subject_hash, email, display_name, created_at, last_login_at) " +
      "SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM app_users WHERE disabled=0) < 50 " +
      "ON CONFLICT(access_subject_hash) DO UPDATE SET email=excluded.email, display_name=excluded.display_name, last_login_at=excluded.last_login_at"
    ).bind(userHash, subjectHash, identity.email, identity.name, now, now).run();
    user = await env.DB.prepare("SELECT user_id,disabled FROM app_users WHERE access_subject_hash=?").bind(subjectHash).first();
    if (!user) {
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM app_users WHERE disabled=0").first();
      if (Number(count?.n || 0) >= 50) throw new Error("REGISTRATION_CAPACITY");
      throw new Error("Could not create the user account.");
    }
    await env.DB.prepare("INSERT OR IGNORE INTO app_user_identities(identity_hash,user_id,email,display_name,created_at,last_seen_at,is_primary) VALUES(?,?,?,?,?,?,1)")
      .bind(subjectHash,user.user_id,identity.email,identity.name,now,now).run();
  } else {
    await env.DB.prepare("UPDATE app_users SET email=?,display_name=?,last_login_at=? WHERE user_id=?")
      .bind(identity.email,identity.name,now,user.user_id).run();
    await env.DB.prepare("UPDATE app_user_identities SET email=?,display_name=?,last_seen_at=? WHERE identity_hash=?")
      .bind(identity.email,identity.name,now,subjectHash).run();
  }
  if (user.disabled) throw new Error("This account is disabled.");
  const session = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
  const sessionHash = await hash(session);
  await env.DB.prepare(
    "INSERT INTO app_sessions (user_id, session_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?) " +
    "ON CONFLICT(user_id) DO UPDATE SET session_hash=excluded.session_hash, created_at=excluded.created_at, last_seen_at=excluded.last_seen_at, expires_at=excluded.expires_at"
  ).bind(user.user_id, sessionHash, now, now, now + 30*24*60*60*1000).run();
  return { user_id:user.user_id, session, expires_at:now + 30*24*60*60*1000 };
}

function cookieValue(request, name) {
  const header = request.headers.get("cookie") || "";
  const item = header.split(";").map(x=>x.trim()).find(x=>x.startsWith(name+"="));
  return item ? decodeURIComponent(item.slice(name.length+1)) : "";
}

export async function requireApplicationUser(request, env) {
  const token = cookieValue(request, "mom_session");
  if (!token) throw new Error("AUTH_REQUIRED");
  const row = await env.DB.prepare(
    "SELECT u.user_id, u.email, u.display_name, s.expires_at FROM app_sessions s " +
    "JOIN app_users u ON u.user_id=s.user_id WHERE s.session_hash=? AND u.disabled=0"
  ).bind(await hash(token)).first();
  if (!row || row.expires_at <= Date.now()) throw new Error("AUTH_REQUIRED");
  await env.DB.prepare("UPDATE app_sessions SET last_seen_at=? WHERE user_id=? AND last_seen_at<?").bind(Date.now(), row.user_id, Date.now()-5*60*1000).run();
  return row;
}

export async function revokeApplicationSession(request, env) {
  const token = cookieValue(request, "mom_session");
  if (token) await env.DB.prepare("DELETE FROM app_sessions WHERE session_hash=?").bind(await hash(token)).run();
}
