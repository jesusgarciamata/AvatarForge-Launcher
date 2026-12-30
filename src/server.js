import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createAuth } from "./auth.js";
import { publicError, ApiError } from "./api-error.js";
import { NocoDbClient } from "./nocodb.js";
import { AvatarForgeClient } from "./avatarforge.js";
import { StateStore } from "./state-store.js";
import { QueueOrchestrator } from "./orchestrator.js";
import { monjeGerman, abroad, sisterSofia } from "./profiles.js";
import { logError } from "./logger.js";

const config = loadConfig();
const auth = createAuth(config);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicDir = join(root, "public");

const avatarforge = new AvatarForgeClient({ ...config.avatarforge, timeoutMs: config.httpTimeoutMs });
const projects = [
  { profile: monjeGerman, tableId: config.nocodb.tableId, stateFile: config.stateFile },
  {
    profile: {
      ...abroad,
      avatarProfileId: config.avatarforge.abroadProfileId || abroad.avatarProfileId,
      payload: { ...abroad.payload, language: config.avatarforge.abroadLanguage },
    },
    tableId: config.nocodb.abroadTableId,
    stateFile: join(dirname(config.stateFile), `abroad-${basename(config.stateFile)}`),
  },
  {
    profile: sisterSofia,
    tableId: config.nocodb.sisterSofiaTableId,
    stateFile: join(dirname(config.stateFile), `sister-sofia-${basename(config.stateFile)}`),
  },
];
if (new Set(projects.map((project) => project.tableId)).size !== projects.length) {
  throw new Error("Cada proyecto necesita una tabla NocoDB distinta");
}
const orchestrators = new Map(projects.map(({ profile, tableId, stateFile }) => [
  profile.id,
  new QueueOrchestrator({
    nocodb: new NocoDbClient({ ...config.nocodb, tableId, timeoutMs: config.httpTimeoutMs }),
    avatarforge,
    profile,
    jobIdField: config.nocodb.jobIdField,
    store: new StateStore(stateFile),
    pollIntervalMs: config.pollIntervalMs,
    timezone: config.timezone,
  }),
]));

function securityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}

function json(response, status, value) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify(value));
}

function redirect(response, location) {
  response.statusCode = 303;
  response.setHeader("Location", location);
  response.setHeader("Cache-Control", "no-store");
  response.end();
}

async function bodyText(request, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new ApiError("Solicitud demasiado grande", { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function jsonBody(request) {
  const type = request.headers["content-type"] || "";
  if (!type.startsWith("application/json")) {
    throw new ApiError("Content-Type debe ser application/json", { status: 415 });
  }
  const text = await bodyText(request);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError("JSON inválido", { status: 400 });
  }
}

function rejectCrossSite(request) {
  if (request.headers["sec-fetch-site"] === "cross-site") {
    throw new ApiError("Solicitud cross-site rechazada", { status: 403 });
  }
}

async function sendFile(response, name, contentType) {
  const contents = await readFile(join(publicDir, name));
  response.statusCode = 200;
  response.setHeader("Content-Type", contentType);
  response.setHeader("Cache-Control", name.endsWith(".html") ? "no-store" : "public, max-age=300");
  response.end(contents);
}

async function handler(request, response) {
  securityHeaders(response);
  let url;

  try {
    url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (request.method === "GET" && url.pathname === "/health") {
      return json(response, 200, { status: "ok" });
    }

    if (request.method === "GET" && url.pathname === "/login") {
      if (auth.authenticated(request)) return redirect(response, "/");
      return await sendFile(response, "login.html", "text/html; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/login.js") {
      return await sendFile(response, "login.js", "text/javascript; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/styles.css") {
      return await sendFile(response, "styles.css", "text/css; charset=utf-8");
    }

    if (request.method === "POST" && url.pathname === "/login") {
      rejectCrossSite(request);
      const params = new URLSearchParams(await bodyText(request));
      if (!auth.validCredentials(params.get("username") || "", params.get("password") || "")) {
        logError("http.login_failed", "Credenciales de acceso rechazadas");
        return redirect(response, "/login?error=1");
      }
      response.setHeader("Set-Cookie", auth.createCookie());
      return redirect(response, "/");
    }

    const isApi = url.pathname.startsWith("/api/");
    if (!auth.authenticated(request)) {
      if (isApi) throw new ApiError("Sesión requerida", { status: 401, code: "unauthorized" });
      return redirect(response, "/login");
    }

    if (request.method === "POST" && url.pathname === "/logout") {
      rejectCrossSite(request);
      response.setHeader("Set-Cookie", auth.clearCookie());
      return redirect(response, "/login");
    }

    if (request.method === "GET" && url.pathname === "/api/projects") {
      return json(response, 200, {
        projects: [...orchestrators.values()].map((item) => item.publicState()),
        pollIntervalMs: config.pollIntervalMs,
      });
    }

    if (request.method === "POST" && url.pathname === "/api/projects/start") {
      rejectCrossSite(request);
      const body = await jsonBody(request);
      if (!Array.isArray(body?.projectIds) || !body.projectIds.length) {
        throw new ApiError("Selecciona al menos un proyecto", { status: 400, code: "project_required" });
      }
      const ids = [...new Set(body.projectIds)];
      if (ids.some((id) => !orchestrators.has(id))) {
        throw new ApiError("Proyecto desconocido", { status: 400, code: "unknown_project" });
      }
      const results = await Promise.all(ids.map(async (id) => {
        const orchestrator = orchestrators.get(id);
        try {
          return { id, project: await orchestrator.start() };
        } catch (error) {
          logError("http.project_start_error", error, { profile: id });
          const safe = publicError(error);
          return { id, project: orchestrator.publicState(), error: safe.message, code: safe.code, status: safe.status };
        }
      }));
      if (results.every((result) => result.error)) {
        const first = results[0];
        return json(response, first.status, { error: results.map((result) => `${result.project.name}: ${result.error}`).join(" | "), code: first.code, results });
      }
      return json(response, 202, { results, project: results.length === 1 ? results[0].project : undefined });
    }

    const action = /^\/api\/projects\/([a-z-]+)\/(check|retry)$/.exec(url.pathname);
    if (request.method === "POST" && action) {
      rejectCrossSite(request);
      await jsonBody(request);
      const orchestrator = orchestrators.get(action[1]);
      if (!orchestrator) throw new ApiError("Proyecto desconocido", { status: 404 });
      const retry = action[2] === "retry";
      if (retry) await orchestrator.retry();
      else await orchestrator.checkHaltedJob();
      return json(response, retry ? 202 : 200, { project: orchestrator.publicState() });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return await sendFile(response, "index.html", "text/html; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/app.js") {
      return await sendFile(response, "app.js", "text/javascript; charset=utf-8");
    }

    throw new ApiError("No encontrado", { status: 404 });
  } catch (error) {
    logError("http.request_error", error, { method: request.method, path: url?.pathname });
    const safe = publicError(error);
    return json(response, safe.status, { error: safe.message, code: safe.code });
  }
}

const server = createServer(handler);

function startupFailure(error) {
  logError("app.startup_error", error);
  for (const orchestrator of orchestrators.values()) orchestrator.shutdown();
  process.exitCode = 1;
}

async function startServer() {
  try {
    await Promise.all([...orchestrators.values()].map((item) => item.init()));
    server.once("error", startupFailure);
    server.listen(config.port, "0.0.0.0", () => {
      console.log(`AvatarForge-Launcher escuchando en el puerto ${config.port}`);
    });
  } catch (error) {
    startupFailure(error);
  }
}

function shutdown() {
  for (const orchestrator of orchestrators.values()) orchestrator.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
await startServer();
