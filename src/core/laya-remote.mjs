/*
 * Laya behind an HTTP endpoint (no model in this process).
 *
 * The core keeps no model files, needs no model memory and starts
 * in milliseconds; the endpoint does the inference. It has the
 * same systemOne()/close() surface as a Laya instance and returns
 * answers in Laya's own shape, so the core decides exactly as it
 * does with the model in-process:
 *
 *   noul    { type: "noul", noul }
 *   score   { type: "score", score, probabilities, legend }
 *   choice  { type: "choice", choice, probabilities }
 *
 * plus `confidence` and `rl_agent` when the endpoint sends them.
 *
 * Two APIs (`api`):
 *
 *   decisions  POST {url}/v1/decisions  { model, state, questions }
 *              The Bifrost gateway's unified endpoint. Answers come
 *              as { kind, value, ... } and are mapped back.
 *   systemone  POST {url}/v1/systemone  { model?, state, questions }
 *              Jev / laya-serve. Answers are already Laya's shape.
 *
 * Both send `Authorization: Bearer <apiKey>`. The key never appears
 * in errors, logs or the options key the core compares on reload.
 *
 *   const laya = await RemoteLaya.load({ url, api, model, apiKey });
 *   await laya.systemOne(state, questions);
 *   await laya.close();
 *
 * load() checks the options only and makes no request: an endpoint
 * that is down fails the first evaluation, which the decide queue
 * retries, instead of keeping the core from starting.
 */
export const REMOTE_APIS = ["decisions", "systemone"];
export const DEFAULT_REMOTE_API = "decisions";
export const DEFAULT_REMOTE_TIMEOUT_MS = 600_000;
export const DEFAULT_REMOTE_CONCURRENCY = 4;
export const DEFAULT_API_KEY_ENV = "BRAINSTEM_LAYA_API_KEY";

const QUESTION_TYPES = ["noul", "score", "choice"];

export class RemoteLaya {
  static async load(options = {}) {
    return new RemoteLaya(options);
  }

  constructor({
    url,
    api = DEFAULT_REMOTE_API,
    model = null,
    apiKey = null,
    apiKeyEnv = DEFAULT_API_KEY_ENV,
    timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
    concurrency = DEFAULT_REMOTE_CONCURRENCY
  } = {}) {
    if (!url) {
      throw new Error("Remote Laya needs a URL (runtime.laya.remote.url or BRAINSTEM_LAYA_URL)");
    }

    let base;
    try {
      base = new URL(url);
    }
    catch {
      throw new Error(`Remote Laya URL is not a valid URL: ${JSON.stringify(String(url))}`);
    }
    if (!["http:", "https:"].includes(base.protocol)) {
      throw new Error(`Remote Laya URL must be http(s), got ${base.protocol}`);
    }

    if (!REMOTE_APIS.includes(api)) {
      throw new Error(`Remote Laya api must be one of ${REMOTE_APIS.join(", ")}, got ${JSON.stringify(api)}`);
    }

    if (api === "decisions" && !model) {
      throw new Error("Remote Laya api \"decisions\" needs a model (runtime.laya.remote.model or BRAINSTEM_LAYA_MODEL)");
    }

    const key =
      apiKey ||
      process.env[DEFAULT_API_KEY_ENV] ||
      (apiKeyEnv ? process.env[apiKeyEnv] : null);
    if (!key) {
      throw new Error(`Remote Laya needs an API key: set ${apiKeyEnv || DEFAULT_API_KEY_ENV}`);
    }

    // Never echo credentials in the URL back in errors.
    base.username = "";
    base.password = "";
    base.search = "";
    base.hash = "";
    const root = base.href.replace(/\/+$/, "").replace(/\/v1$/, "");

    this.api = api;
    this.model = model || null;
    this.endpoint = `${root}/v1/${api}`;
    this.timeoutMs = positive(timeoutMs, DEFAULT_REMOTE_TIMEOUT_MS);
    this.concurrency = Math.max(1, Math.floor(positive(concurrency, DEFAULT_REMOTE_CONCURRENCY)));
    this.closing = new AbortController();
    this.closed = false;

    // Not enumerable: the instance can be inspected without the key.
    Object.defineProperty(this, "apiKey", { value: key, enumerable: false });
  }

  async systemOne(state, questions) {
    if (this.closed) throw new Error("Remote Laya is closed");

    const body = { state, questions };
    if (this.model) body.model = this.model;

    let response;
    try {
      response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs), this.closing.signal])
      });
    }
    catch (error) {
      if (error?.name === "TimeoutError") {
        throw new Error(`Remote Laya request to ${this.endpoint} timed out after ${this.timeoutMs} ms`);
      }
      if (this.closing.signal.aborted) throw new Error("Remote Laya is closed");
      throw new Error(`Remote Laya request to ${this.endpoint} failed: ${error?.cause?.message ?? error?.message ?? error}`);
    }

    let text;
    try {
      text = await response.text();
    }
    catch (error) {
      if (error?.name === "TimeoutError") {
        throw new Error(`Remote Laya request to ${this.endpoint} timed out after ${this.timeoutMs} ms`);
      }
      throw new Error(`Remote Laya response from ${this.endpoint} could not be read: ${error?.message ?? error}`);
    }

    let result = null;
    try {
      result = text ? JSON.parse(text) : null;
    }
    catch {
      // Reported below.
    }

    if (!response.ok || result?.is_bifrost_error) {
      const status = result?.status_code ?? response.status;
      const error = new Error(`Remote Laya ${this.endpoint} returned ${status}: ${errorMessage(result, text)}`);
      error.status = status;
      throw error;
    }

    if (!result || typeof result !== "object" || !result.answers || typeof result.answers !== "object") {
      throw new Error(`Remote Laya ${this.endpoint} returned no answers: ${snippet(text)}`);
    }

    const answers = {};
    for (const [name, question] of Object.entries(questions ?? {})) {
      answers[name] = normalizeAnswer(name, question, result.answers[name], this.endpoint);
    }

    return {
      model: result.model ?? this.model ?? "laya",
      answers,
      ...(result.usage ? { usage: result.usage } : {})
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closing.abort();
  }
}

/*
 * An answer in Laya's shape. Accepts Laya's own fields
 * ({ type, noul|score|choice }) and Bifrost's ({ kind, value }), and
 * checks it answers the question that was asked.
 */
export function normalizeAnswer(name, question, answer, endpoint = "remote Laya") {
  if (!answer || typeof answer !== "object") {
    throw new Error(`${endpoint} returned no answer for question "${name}"`);
  }

  const expected = question?.type;
  const type = answer.type ?? answer.kind;

  if (!QUESTION_TYPES.includes(type)) {
    throw new Error(`${endpoint} answered question "${name}" with unknown type ${JSON.stringify(type)}`);
  }
  if (expected && type !== expected) {
    throw new Error(`${endpoint} answered ${expected} question "${name}" as ${type}`);
  }

  const value = answer[type] ?? answer.value;
  const valid = type === "choice"
    ? typeof value === "string" && value.length > 0
    : typeof value === "number" && Number.isFinite(value);

  if (!valid) {
    throw new Error(`${endpoint} answered question "${name}" without a valid ${type} value`);
  }

  const normalized = { type, [type]: value };

  if (type !== "noul" && answer.probabilities && typeof answer.probabilities === "object") {
    normalized.probabilities = answer.probabilities;
  }
  if (type === "score" && answer.legend && typeof answer.legend === "object") {
    normalized.legend = answer.legend;
  }
  if (typeof answer.confidence === "number") normalized.confidence = answer.confidence;

  const agent = answer.rl_agent ?? answer.action;
  if (agent && typeof agent === "object") normalized.rl_agent = agent;

  return normalized;
}

/*
 * The remote endpoint a config asks for, or null to run Laya
 * locally. A URL selects remote mode. BRAINSTEM_LAYA_URL, _API,
 * _MODEL, _TIMEOUT_MS and _CONCURRENCY override
 * runtime.laya.remote. The key is not part of it: RemoteLaya reads
 * it from the environment (apiKeyEnv, default
 * BRAINSTEM_LAYA_API_KEY).
 */
export function remoteLayaOptions(remote = {}, env = process.env) {
  const config = remote && typeof remote === "object" ? remote : {};
  const url = env.BRAINSTEM_LAYA_URL || config.url;

  if (!url) return null;

  return {
    url,
    api: env.BRAINSTEM_LAYA_API || config.api || DEFAULT_REMOTE_API,
    model: env.BRAINSTEM_LAYA_MODEL || config.model || null,
    apiKeyEnv: config.apiKeyEnv || DEFAULT_API_KEY_ENV,
    timeoutMs: positive(env.BRAINSTEM_LAYA_TIMEOUT_MS ?? config.timeoutMs, DEFAULT_REMOTE_TIMEOUT_MS),
    concurrency: Math.max(1, Math.floor(positive(env.BRAINSTEM_LAYA_CONCURRENCY ?? config.concurrency, DEFAULT_REMOTE_CONCURRENCY)))
  };
}

function positive(value, fallback) {
  const number = Number(value);
  return value !== undefined && value !== null && value !== "" && Number.isFinite(number) && number > 0
    ? number
    : fallback;
}

function errorMessage(result, text) {
  const error = result?.error;
  if (typeof error === "string") return error;
  if (error?.message) return error.message;
  if (typeof result?.message === "string") return result.message;
  if (typeof result?.detail === "string") return result.detail;
  return snippet(text) || "no response body";
}

function snippet(text) {
  const value = String(text ?? "").trim();
  return value.length > 300 ? `${value.slice(0, 300)}…` : value;
}
