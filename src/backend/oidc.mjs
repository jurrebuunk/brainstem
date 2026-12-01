import { createHash, createPublicKey, constants as cryptoConstants, randomBytes, verify as verifySignature } from "node:crypto";

/*
 * Single sign-on through OpenID Connect (authorization code flow with
 * PKCE, confidential client). The API is the client: it sends the
 * browser to the provider, exchanges the code for tokens itself and
 * verifies the ID token (signature from the provider's JWKS, iss, aud,
 * azp, exp, iat, nonce). No access token is used or kept.
 *
 * Sign-in is granted through roles: the values of one claim of the ID
 * token (rolesClaim, a dot path such as "roles", "groups" or
 * "resource_access.brainstem.roles") are mapped to Brainstem roles by
 * roleMapping. A person with no mapped value cannot sign in.
 */

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const JWKS_REFRESH_MIN_MS = 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const HTTP_TIMEOUT_MS = 10_000;

const ALGORITHMS = {
  RS256: { hash: "sha256" },
  RS384: { hash: "sha384" },
  RS512: { hash: "sha512" },
  PS256: { hash: "sha256", pss: true },
  PS384: { hash: "sha384", pss: true },
  PS512: { hash: "sha512", pss: true },
  ES256: { hash: "sha256", ec: true },
  ES384: { hash: "sha384", ec: true },
  ES512: { hash: "sha512", ec: true },
  EdDSA: { hash: null }
};

/*
 * runtime.api.oidc from the config file, with BRAINSTEM_OIDC_*
 * environment variables for what it leaves out. Enabled when an issuer
 * and a client id are set (enabled: false turns it off).
 */
export function normalizeOidcConfig(config = {}, env = process.env) {
  const issuer = trimSlash(config.issuer ?? env.BRAINSTEM_OIDC_ISSUER ?? "");
  const clientId = String(config.clientId ?? env.BRAINSTEM_OIDC_CLIENT_ID ?? "");
  const clientSecret = config.clientSecret
    ?? (config.clientSecretEnv ? env[config.clientSecretEnv] : env.BRAINSTEM_OIDC_CLIENT_SECRET)
    ?? "";
  const explicit = config.enabled ?? parseBoolean(env.BRAINSTEM_OIDC_ENABLED);
  const enabled = explicit === false ? false : Boolean(issuer && clientId);

  const normalized = {
    enabled,
    issuer,
    clientId,
    clientSecret: String(clientSecret),
    redirectUri: config.redirectUri ?? env.BRAINSTEM_OIDC_REDIRECT_URI ?? "",
    postLogoutRedirectUri: config.postLogoutRedirectUri ?? env.BRAINSTEM_OIDC_POST_LOGOUT_REDIRECT_URI ?? "",
    scopes: String(config.scopes ?? env.BRAINSTEM_OIDC_SCOPES ?? "openid profile email"),
    rolesClaim: String(config.rolesClaim ?? env.BRAINSTEM_OIDC_ROLES_CLAIM ?? "roles"),
    usernameClaim: String(config.usernameClaim ?? env.BRAINSTEM_OIDC_USERNAME_CLAIM ?? "preferred_username"),
    roleMapping: parseRoleMapping(config.roleMapping ?? env.BRAINSTEM_OIDC_ROLE_MAPPING),
    label: String(config.label ?? env.BRAINSTEM_OIDC_LABEL ?? "SSO"),
    // Password sign-in next to SSO. Off: only SSO; the first
    // administrator then comes from the provider.
    localLogin: config.localLogin ?? parseBoolean(env.BRAINSTEM_OIDC_LOCAL_LOGIN) ?? true
  };

  if (normalized.enabled) {
    const missing = [
      ["redirectUri", normalized.redirectUri],
      ["clientSecret", normalized.clientSecret]
    ].filter(([, value]) => !value).map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`OIDC is enabled but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set (runtime.api.oidc or BRAINSTEM_OIDC_*)`);
    }
    if (Object.keys(normalized.roleMapping).length === 0) {
      throw new Error("OIDC is enabled but roleMapping is empty: map at least one claim value to a Brainstem role");
    }
    if (!normalized.scopes.split(/\s+/).includes("openid")) {
      normalized.scopes = `openid ${normalized.scopes}`.trim();
    }
  }

  return normalized;
}

/*
 * "brainstem-admin=Administrator,brainstem-viewer=Viewer", JSON
 * ({"brainstem-admin": "Administrator"}) or an object. A value may
 * map to several roles (repeat it, or give a list).
 */
export function parseRoleMapping(value) {
  if (!value) return {};
  let entries;
  if (typeof value === "object") {
    entries = Object.entries(value);
  }
  else if (String(value).trim().startsWith("{")) {
    entries = Object.entries(JSON.parse(String(value)));
  }
  else {
    entries = String(value).split(/[,\n]/).map(part => part.trim()).filter(Boolean).map(part => {
      const index = part.lastIndexOf("=");
      if (index <= 0) throw new Error(`Invalid OIDC role mapping entry '${part}': expected claimValue=RoleName`);
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
    });
  }

  const mapping = {};
  for (const [claimValue, roles] of entries) {
    const names = (Array.isArray(roles) ? roles : [roles]).map(name => String(name).trim()).filter(Boolean);
    if (!claimValue || names.length === 0) continue;
    mapping[claimValue] = [...new Set([...(mapping[claimValue] ?? []), ...names])];
  }
  return mapping;
}

/* Brainstem role names granted by an ID token's claims. */
export function mappedRoleNames(claims, { rolesClaim, roleMapping }) {
  const values = claimValues(claims, rolesClaim);
  const names = new Set();
  for (const value of values) {
    for (const name of roleMapping[value] ?? []) names.add(name);
  }
  return { values, roleNames: [...names] };
}

export function claimValues(claims, path) {
  let value = claims;
  for (const key of String(path).split(".")) {
    if (value === null || typeof value !== "object") return [];
    value = value[key];
  }
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map(String);
}

export function createOidcClient(config, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let discovery = null;
  let discoveredAt = 0;
  let jwks = null;
  let jwksFetchedAt = 0;

  async function metadata() {
    if (discovery && now() - discoveredAt < DISCOVERY_TTL_MS) return discovery;
    const body = await getJson(`${config.issuer}/.well-known/openid-configuration`);
    if (trimSlash(body.issuer ?? "") !== config.issuer) {
      throw new Error(`OIDC discovery issuer '${body.issuer}' does not match the configured issuer '${config.issuer}'`);
    }
    for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
      if (!body[field]) throw new Error(`OIDC discovery document has no ${field}`);
    }
    discovery = body;
    discoveredAt = now();
    return discovery;
  }

  async function keyFor(kid, { refresh = false } = {}) {
    if (!jwks || (refresh && now() - jwksFetchedAt >= JWKS_REFRESH_MIN_MS)) {
      const { jwks_uri: uri } = await metadata();
      jwks = (await getJson(uri)).keys ?? [];
      jwksFetchedAt = now();
    }
    const candidates = jwks.filter(key => (key.use ?? "sig") === "sig" && (!kid || key.kid === kid));
    return candidates.length === 1 || (candidates.length > 1 && kid) ? candidates[0] : null;
  }

  async function getJson(url, options = {}) {
    const response = await fetchImpl(url, {
      ...options,
      headers: { accept: "application/json", ...(options.headers ?? {}) },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : {};
    }
    catch {
      throw new Error(`OIDC provider returned invalid JSON from ${new URL(url).pathname} (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const detail = body?.error_description ?? body?.error ?? `HTTP ${response.status}`;
      throw new Error(`OIDC request to ${new URL(url).pathname} failed: ${detail}`);
    }
    return body;
  }

  return {
    config,

    /* Where to send the browser, with a fresh state, nonce and PKCE pair. */
    async startLogin() {
      const { authorization_endpoint: endpoint } = await metadata();
      const state = randomToken(24);
      const nonce = randomToken(24);
      const codeVerifier = randomToken(48);
      const url = new URL(endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("scope", config.scopes);
      url.searchParams.set("state", state);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
      url.searchParams.set("code_challenge_method", "S256");
      return { url: url.toString(), state, nonce, codeVerifier };
    },

    /* Code → verified ID token claims. */
    async finishLogin({ code, codeVerifier, nonce }) {
      const { token_endpoint: endpoint } = await metadata();
      const tokens = await getJson(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${Buffer.from(`${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`).toString("base64")}`
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: config.redirectUri,
          code_verifier: codeVerifier
        }).toString()
      });
      if (!tokens.id_token) throw new Error("OIDC token response has no id_token");
      const claims = await this.verifyIdToken(tokens.id_token, { nonce });
      return { claims, idToken: tokens.id_token };
    },

    async verifyIdToken(idToken, { nonce }) {
      const { header, payload, signingInput, signature } = decodeJwt(idToken);
      const algorithm = ALGORITHMS[header.alg];
      if (!algorithm) throw new Error(`ID token algorithm '${header.alg}' is not accepted`);

      let jwk = await keyFor(header.kid);
      if (!jwk) jwk = await keyFor(header.kid, { refresh: true });
      if (!jwk) throw new Error("No signing key from the provider matches the ID token");
      if (!verifyJwtSignature(algorithm, jwk, signingInput, signature)) {
        throw new Error("ID token signature is invalid");
      }

      const { issuer } = await metadata();
      const nowSeconds = Math.floor(now() / 1000);
      const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (trimSlash(payload.iss ?? "") !== trimSlash(issuer)) throw new Error("ID token issuer does not match");
      if (!audiences.includes(config.clientId)) throw new Error("ID token audience does not include this client");
      if ((audiences.length > 1 || payload.azp) && payload.azp !== config.clientId) {
        throw new Error("ID token authorized party is not this client");
      }
      if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) throw new Error("ID token has expired");
      if (typeof payload.iat === "number" && payload.iat - CLOCK_SKEW_SECONDS > nowSeconds) throw new Error("ID token is issued in the future");
      if (!payload.sub) throw new Error("ID token has no subject");
      if (payload.nonce !== nonce) throw new Error("ID token nonce does not match");
      return payload;
    },

    /* The provider's sign-out address for an SSO session, if it has one. */
    async logoutUrl({ idToken }) {
      const { end_session_endpoint: endpoint } = await metadata();
      if (!endpoint) return null;
      const url = new URL(endpoint);
      url.searchParams.set("client_id", config.clientId);
      if (idToken) url.searchParams.set("id_token_hint", idToken);
      url.searchParams.set("post_logout_redirect_uri", config.postLogoutRedirectUri || new URL("/", config.redirectUri).toString());
      return url.toString();
    }
  };
}

function decodeJwt(token) {
  const parts = String(token).split(".");
  if (parts.length !== 3) throw new Error("ID token is not a signed JWT");
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")),
      payload: JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")),
      signingInput: Buffer.from(`${parts[0]}.${parts[1]}`),
      signature: Buffer.from(parts[2], "base64url")
    };
  }
  catch {
    throw new Error("ID token could not be decoded");
  }
}

function verifyJwtSignature(algorithm, jwk, signingInput, signature) {
  const key = createPublicKey({ key: jwk, format: "jwk" });
  if (algorithm.pss) {
    return verifySignature(algorithm.hash, signingInput, {
      key,
      padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
      saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
    }, signature);
  }
  if (algorithm.ec) {
    return verifySignature(algorithm.hash, signingInput, { key, dsaEncoding: "ieee-p1363" }, signature);
  }
  return verifySignature(algorithm.hash, signingInput, key, signature);
}

function pkceChallenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

function randomToken(bytes) {
  return randomBytes(bytes).toString("base64url");
}

// client_secret_basic form-encodes id and secret (RFC 6749 §2.3.1).
function formEncode(value) {
  return encodeURIComponent(value).replace(/%20/g, "+");
}

function trimSlash(value) {
  return String(value).replace(/\/+$/, "");
}

function parseBoolean(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}
