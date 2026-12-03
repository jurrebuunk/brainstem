const MAX_ERROR_LENGTH = 500;

/*
 * One JSON request to a Hermes endpoint. Errors carry `status` (none
 * for network errors); the delivery pipeline decides about retrying.
 */
export async function hermesRequest({
  baseUrl,
  token,
  method = "GET",
  path,
  body,
  headers = {},
  signal,
  timeoutMs
}) {
  const signals = [
    signal,
    timeoutMs ? AbortSignal.timeout(timeoutMs) : null
  ].filter(Boolean);

  const response =
    await fetch(`${baseUrl}${path}`, {
      method,
      signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });

  const text =
    await response.text()
      .catch(() => "");

  let json = null;

  try {
    json = text ? JSON.parse(text) : {};
  }
  catch {}

  if (!response.ok) {
    const message =
      json?.error?.message ??
      (typeof json?.error === "string" ? json.error : null) ??
      json?.detail ??
      text.slice(0, MAX_ERROR_LENGTH);

    const error = new Error(
      `Hermes ${method} ${path} failed: ${response.status}${message ? ` - ${message}` : ""}`
    );

    error.status = response.status;
    error.code = json?.error?.code ?? null;
    throw error;
  }

  return json ?? {};
}
