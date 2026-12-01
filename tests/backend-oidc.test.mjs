import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBackendApiServer } from "../src/backend/api-server.mjs";
import { claimValues, mappedRoleNames, normalizeOidcConfig, parseRoleMapping } from "../src/backend/oidc.mjs";
import { DIALECTS, isolatedDatabaseUrl } from "./helpers/database.mjs";

const CLIENT_ID = "brainstem";
const CLIENT_SECRET = "client-secret-for-tests";
const REDIRECT_URI = "https://brainstem.example/api/auth/oidc/callback";

test("role mapping parses pairs, JSON and objects", () => {
  assert.deepEqual(parseRoleMapping("brainstem-admin=Administrator, brainstem-viewer=Viewer,brainstem-admin=Operator"), {
    "brainstem-admin": ["Administrator", "Operator"],
    "brainstem-viewer": ["Viewer"]
  });
  assert.deepEqual(parseRoleMapping('{"/admins": "Administrator", "family": ["Viewer"]}'), {
    "/admins": ["Administrator"],
    family: ["Viewer"]
  });
  assert.deepEqual(parseRoleMapping({ ops: "Operator" }), { ops: ["Operator"] });
  assert.throws(() => parseRoleMapping("no-equals-sign"), /claimValue=RoleName/);

  const claims = { roles: ["brainstem-viewer", "other"], resource_access: { brainstem: { roles: ["brainstem-admin"] } }, groups: "admins" };
  assert.deepEqual(claimValues(claims, "resource_access.brainstem.roles"), ["brainstem-admin"]);
  assert.deepEqual(claimValues(claims, "groups"), ["admins"]);
  assert.deepEqual(claimValues(claims, "missing.path"), []);
  assert.deepEqual(
    mappedRoleNames(claims, { rolesClaim: "roles", roleMapping: parseRoleMapping("brainstem-viewer=Viewer") }).roleNames,
    ["Viewer"]
  );
});

test("oidc config is enabled by issuer and client id and checks what it needs", () => {
  assert.equal(normalizeOidcConfig({}, {}).enabled, false);
  assert.throws(
    () => normalizeOidcConfig({}, { BRAINSTEM_OIDC_ISSUER: "https://idp", BRAINSTEM_OIDC_CLIENT_ID: "x" }),
    /redirectUri and clientSecret are not set/
  );
  assert.throws(
    () => normalizeOidcConfig({ issuer: "https://idp", clientId: "x", clientSecret: "s", redirectUri: "https://app/cb" }, {}),
    /roleMapping is empty/
  );
  const config = normalizeOidcConfig({}, {
    BRAINSTEM_OIDC_ISSUER: "https://idp/realms/hgd1/",
    BRAINSTEM_OIDC_CLIENT_ID: "brainstem",
    BRAINSTEM_OIDC_CLIENT_SECRET: "s",
    BRAINSTEM_OIDC_REDIRECT_URI: "https://app/api/auth/oidc/callback",
    BRAINSTEM_OIDC_ROLE_MAPPING: "brainstem-admin=Administrator",
    BRAINSTEM_OIDC_SCOPES: "profile email",
    BRAINSTEM_OIDC_LOCAL_LOGIN: "false"
  });
  assert.equal(config.enabled, true);
  assert.equal(config.issuer, "https://idp/realms/hgd1");
  assert.equal(config.scopes, "openid profile email");
  assert.equal(config.localLogin, false);
  assert.equal(normalizeOidcConfig({ enabled: false, issuer: "https://idp", clientId: "x" }, {}).enabled, false);
});

for (const dialect of DIALECTS) test(`single sign-on creates accounts, syncs roles and refuses bad tokens (${dialect})`, async t => {
  const idp = await startFakeIdp();
  const { api, database } = await startApi(idp, {}, dialect);
  t.after(async () => {
    await api.close();
    await idp.close();
    await database.drop();
  });

  // Discovery-driven redirect with state, nonce and PKCE.
  const status = await fetch(`${api.url}/api/auth/status`).then(response => response.json());
  assert.deepEqual(status.oidc, { enabled: true, label: "buunk" });
  assert.equal(status.localLogin, true);

  const first = await signIn(api, idp, { sub: "user-1", preferred_username: "Jurre", name: "Jurre B", roles: ["brainstem-admin"] }, "/stats");
  assert.equal(first.response.status, 302);
  assert.equal(first.response.headers.get("location"), "/stats");
  assert.equal(first.authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(first.authorize.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(first.authorize.searchParams.get("redirect_uri"), REDIRECT_URI);
  assert.match(first.authorize.searchParams.get("scope"), /^openid /);
  assert.equal(idp.lastTokenRequest.authorization, `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`);
  assert.equal(
    createHash("sha256").update(idp.lastTokenRequest.body.get("code_verifier")).digest("base64url"),
    first.authorize.searchParams.get("code_challenge")
  );

  const me = await fetch(`${api.url}/api/auth/me`, { headers: { cookie: first.cookie } }).then(response => response.json());
  assert.equal(me.user.username, "Jurre");
  assert.equal(me.user.name, "Jurre B");
  assert.equal(me.user.sso, true);
  assert.deepEqual(me.user.roles.map(role => role.name), ["Administrator"]);
  assert.ok(me.user.permissions.includes("roles:manage"));

  // An SSO account has no password.
  const passwordLogin = await fetch(`${api.url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "Jurre", password: "!sso" })
  });
  assert.equal(passwordLogin.status, 401);

  // Its roles are the provider's: editing them in Brainstem is refused.
  const roles = await fetch(`${api.url}/api/roles`, { headers: { cookie: first.cookie } }).then(response => response.json());
  const viewer = roles.roles.find(role => role.name === "Viewer");
  const changeRoles = await fetch(`${api.url}/api/users/${me.user.id}`, {
    method: "PUT",
    headers: { cookie: first.cookie, "content-type": "application/json", "x-csrf-token": me.csrfToken },
    body: JSON.stringify({ roleIds: [viewer.id] })
  });
  assert.equal(changeRoles.status, 409);

  // The next sign-in follows the provider's roles; same account.
  const second = await signIn(api, idp, { sub: "user-1", preferred_username: "Jurre", name: "Jurre Buunk", roles: ["brainstem-viewer"] });
  const meAgain = await fetch(`${api.url}/api/auth/me`, { headers: { cookie: second.cookie } }).then(response => response.json());
  assert.equal(meAgain.user.id, me.user.id);
  assert.equal(meAgain.user.name, "Jurre Buunk");
  assert.deepEqual(meAgain.user.roles.map(role => role.name), ["Viewer"]);

  // A username that is taken (case-insensitive) gets a suffix.
  const other = await signIn(api, idp, { sub: "user-2", preferred_username: "jurre", roles: ["brainstem-viewer"] });
  const otherMe = await fetch(`${api.url}/api/auth/me`, { headers: { cookie: other.cookie } }).then(response => response.json());
  assert.equal(otherMe.user.username, "jurre-2");

  // No mapped role: refused, no session.
  const refused = await signIn(api, idp, { sub: "user-3", preferred_username: "guest", roles: ["cloudreve-user"] });
  assert.equal(refused.response.headers.get("location"), "/?authError=no_access");
  assert.equal(refused.cookie, "");

  // Tampered nonce, wrong audience, foreign key, expired token.
  for (const [override, label] of [
    [{ nonce: "other" }, "nonce"],
    [{ aud: "someone-else" }, "audience"],
    [{ exp: Math.floor(Date.now() / 1000) - 3600 }, "expiry"],
    [{ signWithForeignKey: true }, "signature"]
  ]) {
    const bad = await signIn(api, idp, { sub: "user-1", preferred_username: "Jurre", roles: ["brainstem-admin"], ...override });
    assert.equal(bad.response.headers.get("location"), "/?authError=failed", label);
    assert.equal(bad.cookie, "", label);
  }

  // A state is used once.
  const replay = await fetch(`${api.url}/api/auth/oidc/callback?code=x&state=${first.state}`, { redirect: "manual" });
  assert.equal(replay.headers.get("location"), "/?authError=expired");

  // The provider refused (cancel on the login page).
  const cancelled = await startLogin(api);
  const denied = await fetch(`${api.url}/api/auth/oidc/callback?error=access_denied&state=${cancelled.state}`, { redirect: "manual" });
  assert.equal(denied.headers.get("location"), "/?authError=denied");

  // returnTo never leaves the app.
  for (const target of ["https://evil.example/", "//evil.example", "/api/users", "/\\evil.example"]) {
    const start = await startLogin(api, target);
    const back = await finishLogin(api, idp, start, { sub: "user-1", preferred_username: "Jurre", roles: ["brainstem-admin"] });
    assert.equal(back.headers.get("location"), "/", target);
  }

  // A disabled SSO account stays out.
  const admin = await signIn(api, idp, { sub: "user-1", preferred_username: "Jurre", roles: ["brainstem-admin"] });
  const adminMe = await fetch(`${api.url}/api/auth/me`, { headers: { cookie: admin.cookie } }).then(response => response.json());
  const disable = await fetch(`${api.url}/api/users/${otherMe.user.id}`, {
    method: "PUT",
    headers: { cookie: admin.cookie, "content-type": "application/json", "x-csrf-token": adminMe.csrfToken },
    body: JSON.stringify({ active: false })
  });
  assert.equal(disable.status, 200);
  const disabled = await signIn(api, idp, { sub: "user-2", preferred_username: "jurre", roles: ["brainstem-viewer"] });
  assert.equal(disabled.response.headers.get("location"), "/?authError=disabled");

  // Signing out also ends the provider session.
  const logout = await fetch(`${api.url}/api/auth/logout`, {
    method: "POST",
    headers: { cookie: admin.cookie, "x-csrf-token": adminMe.csrfToken }
  }).then(response => response.json());
  const logoutUrl = new URL(logout.logoutUrl);
  assert.equal(logoutUrl.pathname, "/realms/test/logout");
  assert.equal(logoutUrl.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(logoutUrl.searchParams.get("post_logout_redirect_uri"), "https://brainstem.example/");
  assert.ok(logoutUrl.searchParams.get("id_token_hint"));
});

for (const dialect of DIALECTS) test(`with password sign-in off, SSO is the only way in (${dialect})`, async t => {
  const idp = await startFakeIdp();
  const { api, database } = await startApi(idp, { localLogin: false }, dialect);
  t.after(async () => {
    await api.close();
    await idp.close();
    await database.drop();
  });

  const status = await fetch(`${api.url}/api/auth/status`).then(response => response.json());
  assert.equal(status.localLogin, false);
  // No first-run setup: the first administrator signs in through SSO.
  assert.equal(status.setupRequired, false);

  const setup = await fetch(`${api.url}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "v3ry-long-random-root-passphrase!" })
  });
  assert.equal(setup.status, 403);
  const login = await fetch(`${api.url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "v3ry-long-random-root-passphrase!" })
  });
  assert.equal(login.status, 403);

  const admin = await signIn(api, idp, { sub: "first", preferred_username: "first-admin", roles: ["brainstem-admin"] });
  assert.equal(admin.response.headers.get("location"), "/");
  assert.ok(admin.cookie.includes("brainstem_session="));
});

async function startApi(idp, overrides, dialect) {
  const dir = await mkdtemp(join(tmpdir(), "brainstem-oidc-"));
  const configPath = join(dir, "brainstem.config.mjs");
  await writeFile(configPath, "export default {}\n");
  const database = await isolatedDatabaseUrl(dialect);
  const api = createBackendApiServer({
    host: "127.0.0.1",
    port: 0,
    configPath,
    databaseUrl: database.url,
    oidc: normalizeOidcConfig({
      issuer: idp.issuer,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      label: "buunk",
      roleMapping: "brainstem-admin=Administrator,brainstem-viewer=Viewer",
      ...overrides
    }, {})
  });
  await api.listen();
  return { api, database };
}

async function startLogin(api, returnTo = "/") {
  const response = await fetch(`${api.url}/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`, { redirect: "manual" });
  assert.equal(response.status, 302);
  const authorize = new URL(response.headers.get("location"));
  return { authorize, state: authorize.searchParams.get("state"), nonce: authorize.searchParams.get("nonce") };
}

async function finishLogin(api, idp, start, claims) {
  const code = idp.issueCode({ nonce: start.nonce, ...claims });
  return await fetch(`${api.url}/api/auth/oidc/callback?code=${code}&state=${start.state}`, { redirect: "manual" });
}

async function signIn(api, idp, claims, returnTo = "/") {
  const start = await startLogin(api, returnTo);
  const response = await finishLogin(api, idp, start, claims);
  const cookie = (response.headers.getSetCookie?.() ?? []).map(value => value.split(";")[0]).join("; ");
  return { ...start, response, cookie };
}

/* A minimal OpenID provider: discovery, JWKS, token endpoint. */
async function startFakeIdp() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const foreign = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
  const codes = new Map();
  const idp = { lastTokenRequest: null };

  const server = http.createServer(async (request, response) => {
    const path = new URL(request.url, "http://idp").pathname.replace(/^\/realms\/test/, "");
    const json = (body, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (path === "/.well-known/openid-configuration") {
      return json({
        issuer: idp.issuer,
        authorization_endpoint: `${idp.issuer}/auth`,
        token_endpoint: `${idp.issuer}/token`,
        jwks_uri: `${idp.issuer}/certs`,
        end_session_endpoint: `${idp.issuer}/logout`
      });
    }
    if (path === "/certs") return json({ keys: [jwk] });
    if (path === "/token" && request.method === "POST") {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = new URLSearchParams(raw);
      idp.lastTokenRequest = { authorization: request.headers.authorization, body };
      const claims = codes.get(body.get("code"));
      codes.delete(body.get("code"));
      if (!claims || body.get("redirect_uri") !== REDIRECT_URI) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: "unused", token_type: "Bearer", id_token: signIdToken(claims) });
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  idp.issuer = `http://127.0.0.1:${server.address().port}/realms/test`;

  function signIdToken({ signWithForeignKey, ...overrides }) {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid: "test-key" };
    const payload = { iss: idp.issuer, aud: CLIENT_ID, azp: CLIENT_ID, iat: now, exp: now + 300, ...overrides };
    const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    const signature = sign("sha256", Buffer.from(input), signWithForeignKey ? foreign : privateKey).toString("base64url");
    return `${input}.${signature}`;
  }

  idp.issueCode = claims => {
    const code = Math.random().toString(36).slice(2);
    codes.set(code, claims);
    return code;
  };
  idp.close = () => new Promise(resolve => server.close(resolve));
  return idp;
}
