import { ApiError } from "./api-error.js";

function safeBodyText(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 2_000);
  }
}

function diagnosticText(value) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 500)
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL]")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "[credencial]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function validationIssue(issue) {
  if (typeof issue === "string") return diagnosticText(issue);
  if (!issue || typeof issue !== "object") return "";
  const path = issue.path ?? issue.field ?? issue.loc;
  const field = diagnosticText(Array.isArray(path) ? path.join(".") : path);
  const reason = diagnosticText(issue.reason ?? issue.message ?? issue.msg);
  return [field, reason].filter(Boolean).join(": ");
}

function responseDetails(body) {
  if (!body || typeof body !== "object") return [];
  const details = [diagnosticText(body.error ?? body.message)];
  if (typeof body.code === "string" && /^[a-z0-9_]{1,80}$/i.test(body.code)) {
    details.push(body.code);
  }
  for (const value of [body.details, body.errors, body.detail]) {
    const issues = Array.isArray(value) ? value : [value];
    details.push(...issues.slice(0, 6).map(validationIssue));
  }
  return [...new Set(details.filter(Boolean))].slice(0, 8);
}

function networkReason(error) {
  if (error?.name === "TimeoutError") return "Tiempo de espera agotado";
  const cause = error?.cause;
  const errors = [cause, ...(Array.isArray(cause?.errors) ? cause.errors : [])];
  const codes = [...new Set(errors.map((item) => item?.code).filter((code) =>
    typeof code === "string" && /^[A-Z0-9_]+$/.test(code)))];
  return codes.length ? codes.join(", ") : diagnosticText(cause?.message ?? error?.message) || "Error de red";
}

export async function requestJson(url, {
  method = "GET",
  headers = {},
  body,
  timeoutMs = 30_000,
} = {}) {
  const target = new URL(url);
  let response;
  let text;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    throw new ApiError(`${method} ${target.host}${target.pathname}: ${networkReason(error)}`, {
      code: "network_error",
    });
  }

  const parsed = safeBodyText(text);
  if (!response.ok) {
    const details = responseDetails(parsed);
    const suffix = details.length ? `: ${details.join(" | ")}` : "";
    throw new ApiError(`${method} ${target.host}${target.pathname} respondió HTTP ${response.status}${suffix}`, {
      status: response.status,
      body: parsed,
      code: "upstream_error",
    });
  }
  return parsed;
}
