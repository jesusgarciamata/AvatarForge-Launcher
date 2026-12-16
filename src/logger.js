import { ApiError } from "./api-error.js";

export function logError(event, error, context = {}) {
  let message = error instanceof Error ? error.message : String(error);
  for (const name of ["AVATARFORGE_API_KEY", "NOCODB_API_TOKEN", "DASHBOARD_PASSWORD", "SESSION_SECRET"]) {
    const secret = process.env[name]?.trim();
    if (secret) message = message.replaceAll(secret, "[credencial]");
  }
  message = message
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL]")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "[credencial]")
    .slice(0, 3_000);

  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    event,
    ...context,
    ...(error instanceof ApiError ? { code: error.code, status: error.status || undefined } : {}),
    message,
  }));
}
