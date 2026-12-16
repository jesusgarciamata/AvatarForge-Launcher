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

export async function requestJson(url, {
  method = "GET",
  headers = {},
  body,
  timeoutMs = 30_000,
} = {}) {
  let response;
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
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "Tiempo de espera agotado" : error.message;
    throw new ApiError(`No se pudo conectar con ${new URL(url).host}: ${reason}`, {
      code: "network_error",
    });
  }

  const text = await response.text();
  const parsed = safeBodyText(text);
  if (!response.ok) {
    const target = new URL(url);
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
