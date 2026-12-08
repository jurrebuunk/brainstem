/*
 * Send one room event: an m.room.message, or another type such as
 * m.reaction (eventType).
 *
 * txnId makes the send idempotent: Matrix returns the original
 * event for a repeated (access token, txnId) pair. Pass the
 * delivery's idempotency key; without one a random id is used
 * for this call (shared by its retries).
 */
export async function sendRoomMessage({
  homeserver,
  roomId,
  token,
  content,
  retry,
  signal,
  txnId,
  eventType = "m.room.message"
}) {
  txnId ??= randomTxnId();

  return await withRetry(
    retry,
    signal,
    () => sendOnce({
      homeserver,
      roomId,
      token,
      content,
      signal,
      txnId,
      eventType
    })
  );
}

function randomTxnId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const MAX_ERROR_BODY_LENGTH = 500;

async function sendOnce({
  homeserver,
  roomId,
  token,
  content,
  signal,
  txnId,
  eventType = "m.room.message"
}) {
  const url =
    `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(eventType)}/${encodeURIComponent(txnId)}`;

  const response =
    await fetch(url, {
      method: "PUT",
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(content)
    });

  if (!response.ok) {
    const body =
      await response.text()
        .catch(() => "");

    // The same reaction from this account is already there (a later
    // delivery of the same reply): nothing left to do.
    if (
      eventType === "m.reaction" &&
      response.status === 400 &&
      /M_DUPLICATE_ANNOTATION|same reaction twice/i.test(body)
    ) {
      return {
        eventId: null,
        duplicate: true
      };
    }

    if (
      response.status === 400 &&
      content?.["m.relates_to"] &&
      body.includes("Cannot start threads")
    ) {
      const fallbackContent = {
        ...content
      };

      delete fallbackContent["m.relates_to"];

      // The rejected request created no event, so the
      // fallback may reuse the txnId under a suffix.
      return await sendOnce({
        homeserver,
        roomId,
        token,
        content: fallbackContent,
        signal,
        txnId: `${txnId}-unthreaded`,
        eventType
      });
    }

    throw matrixError(response, body);
  }

  const json = typeof response.json === "function"
    ? await response.json()
        .catch(() => ({}))
    : {};

  return {
    eventId: json.event_id ?? null
  };
}

async function withRetry(retry, signal, fn) {
  let delayMs = retry.minDelayMs;
  let lastError;

  for (let attempt = 1; attempt <= retry.attempts; attempt += 1) {
    try {
      return await fn();
    }
    catch (error) {
      lastError = error;

      if (
        signal?.aborted ||
        attempt >= retry.attempts ||
        !isRetryable(error)
      ) {
        throw error;
      }

      const waitMs =
        error.retryAfterMs ?? delayMs;

      await sleep(waitMs, signal);

      delayMs = Math.min(
        retry.maxDelayMs,
        delayMs * retry.factor
      );
    }
  }

  throw lastError;
}

/*
 * One Client-Server API GET. Inputs don't retry here: a failed poll
 * is retried by the runtime (runtime.retry / the input's retry).
 */
export async function matrixGet({
  homeserver,
  token,
  path,
  query = {},
  signal,
  timeoutMs
}) {
  const url =
    new URL(`${homeserver}/_matrix/client/v3${path}`);

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }

  const signals = [
    signal,
    timeoutMs ? AbortSignal.timeout(timeoutMs) : null
  ].filter(Boolean);

  const response =
    await fetch(url, {
      method: "GET",
      signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      headers: {
        authorization: `Bearer ${token}`
      }
    });

  const body =
    await response.text()
      .catch(() => "");

  if (!response.ok) {
    throw matrixError(response, body, "request");
  }

  return body ? JSON.parse(body) : {};
}

const RECEIPT_RETRY = {
  attempts: 3,
  minDelayMs: 500,
  maxDelayMs: 5_000,
  factor: 2
};

/*
 * Mark eventId, and everything before it, read for this account:
 * receiptType "m.read" (others see it) or "m.read.private" (only the
 * account's own clients). Retried like a send: 429 (after its
 * retry_after_ms), 5xx and network errors.
 */
export async function sendReadReceipt({
  homeserver,
  token,
  roomId,
  eventId,
  receiptType = "m.read",
  retry = RECEIPT_RETRY,
  signal,
  timeoutMs
}) {
  const path =
    `/rooms/${encodeURIComponent(roomId)}/receipt/${encodeURIComponent(receiptType)}/${encodeURIComponent(eventId)}`;

  return await withRetry(
    retry,
    signal,
    () => matrixPost({
      homeserver,
      token,
      path,
      body: {},
      signal,
      timeoutMs,
      action: "receipt"
    })
  );
}

/*
 * One Client-Server API POST, without retries (see withRetry).
 */
export async function matrixPost({
  homeserver,
  token,
  path,
  body = {},
  signal,
  timeoutMs,
  action = "request"
}) {
  const signals = [
    signal,
    timeoutMs ? AbortSignal.timeout(timeoutMs) : null
  ].filter(Boolean);

  const response =
    await fetch(`${homeserver}/_matrix/client/v3${path}`, {
      method: "POST",
      signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });

  const text =
    await response.text()
      .catch(() => "");

  if (!response.ok) {
    throw matrixError(response, text, action);
  }

  try {
    return text ? JSON.parse(text) : {};
  }
  catch {
    return {};
  }
}

function matrixError(response, body, action = "send") {
  let parsed = null;

  try {
    parsed = body ? JSON.parse(body) : null;
  }
  catch {}

  const message =
    parsed?.error ?? summarizeBody(body);

  const error = new Error(
    `Matrix ${action} failed: ${response.status} ${response.statusText}${message ? ` - ${message}` : ""}`
  );

  error.status = response.status;

  if (response.status === 429) {
    error.retryAfterMs =
      parsed?.retry_after_ms ??
      retryAfterHeaderMs(response.headers?.get?.("retry-after"));
  }

  return error;
}

function summarizeBody(body) {
  if (!body) {
    return "";
  }

  const text = body
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (text.length <= MAX_ERROR_BODY_LENGTH) {
    return text;
  }

  return `${text.slice(0, MAX_ERROR_BODY_LENGTH)}…`;
}

function isRetryable(error) {
  return (
    error.status === 429 ||
    error.status >= 500 ||
    error.status === undefined
  );
}

function retryAfterHeaderMs(value) {
  if (!value) {
    return null;
  }

  const seconds = Number(value);

  return Number.isFinite(seconds)
    ? seconds * 1000
    : null;
}

function sleep(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    const timeout = setTimeout(resolve, ms);

    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true }
    );
  });
}
