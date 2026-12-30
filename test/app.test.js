import test from "node:test";
import assert from "node:assert/strict";
import { AvatarForgeClient, readVideoFields } from "../src/avatarforge.js";
import { monjeGerman, abroad, sisterSofia } from "../src/profiles.js";
import { loadConfig } from "../src/config.js";
import { NocoDbClient } from "../src/nocodb.js";
import { QueueOrchestrator, completionStatus } from "../src/orchestrator.js";

const record = {
  Id: 7,
  Title: "Monje German title",
  Script: "Complete script",
  "Thumb Reference URL": "https://www.youtube.com/watch?v=example",
  Status: "Ready",
  AvatarForgeJobId: null,
};

async function waitFor(predicate, timeoutMs = 1_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("envía la voz actual del perfil y resuelve el look con miniatura opcional", async (t) => {
  const calls = [];
  const freshLook = "https://image.example/monje.jpg";
  const voice = {
    method: "fishAudio",
    provider: "fishAudio",
    voiceId: "fish-custom-id",
    model: "s1",
    voiceSettings: { speed: 1.1 },
  };
  let savedVoice = voice;
  let expectedVoice = voice;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    calls.push([path, request.method]);
    assert.equal(request.headers.Authorization, "Bearer test");
    if (path === `/api/v1/avatars/${monjeGerman.avatarProfileId}`) {
      return Response.json({
        id: monjeGerman.avatarProfileId,
        look: { avatar_id: "new-avatar", avatar_group_id: "new-group", look_id: "new-look" },
        voice: savedVoice,
      });
    }
    if (path.endsWith("/catalog")) return Response.json({ avatars: [] });
    if (path.endsWith("/catalog/refresh")) {
      return Response.json({ avatars: [{
        avatar_id: "new-avatar", group_id: "new-group", name: "Monj",
        looks: [{ look_id: "new-look", name: "Monj", image_url: freshLook, is_valid: true }],
      }] });
    }
    assert.equal(path, "/api/v1/jobs");
    const body = JSON.parse(request.body);
    assert.equal(body.videoTitle, record.Title);
    assert.equal(body.customScript, record.Script);
    assert.equal(body.mode, "standard");
    assert.equal(body.language, "German");
    assert.equal(body.avatarProfileId, monjeGerman.avatarProfileId);
    assert.deepEqual(body.voice, expectedVoice);
    assert.equal(body.aiAvatar.selectedLook.imageUrl, freshLook);
    assert.equal(body.aiAvatar.lookId, "new-look");
    assert.equal(body.generateThumbnail, true);
    assert.equal(body.referenceThumbnailUrl, record["Thumb Reference URL"]);
    for (const field of ["payload", "generationSettings", "generationSnapshot", "videoLengthMinutes", "videoIdentity"]) {
      assert.equal(field in body, false);
    }
    return Response.json({ job_id: "job-1", status: "queued" }, { status: 201 });
  });
  const client = new AvatarForgeClient({ baseUrl: "https://api.example", apiKey: "test" });
  const payload = await client.prepareJob(record, monjeGerman);
  assert.deepEqual(await client.createJob(payload), { jobId: "job-1", status: "queued" });
  assert.deepEqual(calls.slice(-2), [["/api/v1/avatars/catalog/refresh", "POST"], ["/api/v1/jobs", "POST"]]);

  savedVoice = {
    method: "fishAudio",
    provider: "fishAudio",
    voice_id: "fish-new-custom-id",
    model: "s1",
    voice_settings: { speed: 0.9 },
  };
  expectedVoice = { ...voice, voiceId: "fish-new-custom-id", voiceSettings: { speed: 0.9 } };
  await client.createJob(await client.prepareJob(record, monjeGerman));

  const mixedSettings = {
    speed: 0.95,
    normalize_loudness: true,
    top_p: 0.7,
    text_normalization: false,
    normalizeLoudness: true,
    topP: 0.7,
    textNormalization: false,
  };
  savedVoice = { ...voice, model: "s3-pro-free", voiceSettings: mixedSettings };
  expectedVoice = { ...voice, model: "s3-pro-free", voiceSettings: { speed: 0.95 } };
  await client.createJob(await client.prepareJob(record, monjeGerman));

  savedVoice = { ...voice, voiceSettings: mixedSettings };
  expectedVoice = savedVoice;
  await client.createJob(await client.prepareJob(record, monjeGerman));

  const callsBefore = calls.length;
  savedVoice = { method: "fishAudio", provider: "fishAudio" };
  await assert.rejects(() => client.prepareJob(record, monjeGerman), { code: "missing_profile_voice_id" });
  savedVoice = null;
  await assert.rejects(() => client.prepareJob(record, monjeGerman), { code: "invalid_profile_voice" });
  assert.deepEqual(calls.slice(callsBefore), [
    [`/api/v1/avatars/${monjeGerman.avatarProfileId}`, "GET"],
    [`/api/v1/avatars/${monjeGerman.avatarProfileId}`, "GET"],
  ]);

  assert.deepEqual(readVideoFields({ ...record, "Thumb Reference URL": " " }), {
    videoTitle: record.Title, customScript: record.Script,
  });
});

test("rechaza un registro incompleto antes de llamar AvatarForge", () => {
  assert.throws(
    () => readVideoFields({ ...record, Script: "" }),
    /no tiene Script/,
  );
});

test("Abroad conserva el look joven aunque el perfil y el catálogo indiquen Mark", async (t) => {
  const profileId = "5d8a4623-2f2b-49d7-b97a-98558774196d";
  const avatarId = "6c496687bbfb46438e1bfc31add2cc92";
  const lookId = "3ac4cb8c43ee4f458df8501d3cea9916";
  const jovenUrl = "https://example.com/joven.jpg";
  const markUrl = "https://example.com/mark.jpg";
  let profiles = [{ id: profileId, name: "Green" }, { id: "other-id", name: "Other" }];
  let jovenAvailable = true;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === "/api/v1/avatars") return Response.json(profiles);
    if (path === `/api/v1/avatars/${profileId}`) {
      return Response.json({
        id: profileId,
        look: { avatar_id: avatarId, group_id: avatarId, look_id: avatarId },
        voice: { method: "fishAudio", provider: "fishAudio", model: "s3-pro-free",
          voice_id: "old-id", voice_settings: { speed: 0.9, top_p: 0.7 } },
      });
    }
    if (path === "/api/v1/avatars/catalog" || path === "/api/v1/avatars/catalog/refresh") {
      return Response.json({ avatars: [{
        avatar_id: avatarId, group_id: avatarId, name: "GreenAbroad",
        looks: [
          { look_id: avatarId, name: "Mark", index: 1, image_url: markUrl },
          ...(jovenAvailable ? [{ look_id: lookId, name: "joven", index: 0, image_url: jovenUrl }] : []),
        ],
      }] });
    }
    assert.equal(path, "/api/v1/jobs");
    const payload = JSON.parse(request.body);
    assert.equal(payload.avatarProfileId, profileId);
    assert.equal(payload.keepLook, true);
    assert.equal(payload.aiAvatar.avatarId, avatarId);
    assert.equal(payload.aiAvatar.avatarGroupId, avatarId);
    assert.equal(payload.aiAvatar.lookId, lookId);
    assert.equal(payload.aiAvatar.selectedLook.lookId, lookId);
    assert.equal(payload.aiAvatar.lookImageUrl, jovenUrl);
    assert.equal(payload.aiAvatar.selectedAvatar.primaryLookId, avatarId);
    assert.equal(payload.aiAvatar.selectedAvatar.avatarImageUrl, markUrl);
    assert.equal(payload.aiAvatar.selectedAvatar.numLooks, 2);
    assert.equal(payload.backgroundMusic, "off");
    assert.equal(payload.soundEffects, "off");
    assert.equal(payload.language, "English");
    assert.equal(payload.videoTitle, record.Title);
    assert.equal(payload.customScript, record.Script);
    assert.equal(payload.referenceThumbnailUrl, record["Thumb Reference URL"]);
    assert.equal("style" in payload, false);
    assert.deepEqual(payload.voice, { ...abroad.voice, voiceSettings: { speed: 0.9 } });
    return Response.json({ job_id: "abroad-job", status: "queued" });
  });
  const client = new AvatarForgeClient({ baseUrl: "https://api.example", apiKey: "test" });
  const payload = await client.prepareJob(record, abroad);
  assert.deepEqual(await client.createJob(payload), { jobId: "abroad-job", status: "queued" });
  assert.equal(requests.includes("/api/v1/avatars"), false);
  profiles.push({ id: "duplicate", name: "Green" });
  await assert.rejects(() => client.prepareJob(record, { ...abroad, avatarProfileId: null }), { code: "avatar_profile_lookup_failed" });
  jovenAvailable = false;
  await assert.rejects(() => client.prepareJob(record, abroad), { code: "avatar_look_unavailable" });
  assert.equal(requests.filter((path) => path === "/api/v1/jobs").length, 1);
});

test("muestra el endpoint y el campo que AvatarForge rechaza", async (t) => {
  const client = new AvatarForgeClient({ baseUrl: "http://avatarforge:8000", apiKey: "mock" });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    error: "Validation failed",
    code: "invalid_voice",
    details: ["Check the saved avatar voice"],
    errors: [
      { path: ["voice", "voiceId"], message: "Required" },
      { path: "aiAvatar.lookImageUrl", reason: "Unable to fetch https://example.com/look?signature=mock-secret" },
    ],
  }, { status: 400 }));

  await assert.rejects(() => client.createJob({}), {
    status: 400,
    message: "POST avatarforge:8000/api/v1/jobs respondió HTTP 400: Validation failed | invalid_voice | Check the saved avatar voice | voice.voiceId: Required | aiAvatar.lookImageUrl: Unable to fetch [URL]",
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("sisterSofia usa la voz Fish Audio configurada y conserva el look elegido", async (t) => {
  const profileId = "8fc41ce1-ce52-4069-86e1-91800f20495c";
  const avatarId = "520c199ba93c44f2b5552fc848cc0f6b";
  const lookId = "e6b3a3ab049240cd8dacd89d1e860ad3";
  const otherLook = "5eac93a3efbb4782a02f0c97b48f65a4";
  const photoUrl = "https://example.com/sofia.jpg";
  let submitted = null;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    if (path === `/api/v1/avatars/${profileId}`) return Response.json({
      id: profileId,
      look: { avatar_id: avatarId, avatar_group_id: avatarId, look_id: otherLook },
      voice: { method: "fishAudio", provider: "fishAudio", model: "s3-pro-free", voiceId: "wrong-voice" },
    });
    if (path === "/api/v1/avatars/catalog") return Response.json({ avatars: [{
      name: "irina", avatar_id: avatarId, group_id: avatarId,
      looks: [
        { look_id: otherLook, name: "Irina in her habit", image_url: "https://example.com/other.jpg" },
        { look_id: lookId, name: "Irina in her habit", image_url: photoUrl },
        { look_id: avatarId, name: "irina", image_url: "https://example.com/primary.jpg" },
      ],
    }] });
    assert.equal(path, "/api/v1/jobs");
    submitted = JSON.parse(request.body);
    return Response.json({ job_id: "sofia-job", status: "queued" }, { status: 201 });
  });

  const client = new AvatarForgeClient({ baseUrl: "https://api.example", apiKey: "test" });
  const payload = await client.prepareJob(record, sisterSofia);
  await client.createJob(payload);
  assert.equal(submitted.avatarProfileId, profileId);
  assert.equal(submitted.keepLook, true);
  assert.equal(submitted.aiAvatar.lookId, lookId);
  assert.equal(submitted.aiAvatar.selectedLook.lookId, lookId);
  assert.equal(submitted.aiAvatar.lookImageUrl, photoUrl);
  assert.equal(submitted.aiAvatar.selectedAvatar.primaryLookId, avatarId);
  assert.equal(submitted.aiAvatar.avatarGroupId, avatarId);
  assert.deepEqual(submitted.voice, {
    method: "fishAudio", provider: "fishAudio",
    voiceId: "5b95220ea21a455ca0e27541c22ecf2e", model: "s3-pro-free",
  });
  assert.equal(submitted.mode, "standard");
  assert.equal(submitted.format, "Documentary");
  assert.equal(submitted.language, "English");
  assert.equal(submitted.videoTitle, record.Title);
  assert.equal(submitted.customScript, record.Script);
  assert.equal(submitted.referenceThumbnailUrl, record["Thumb Reference URL"]);
  assert.equal(submitted.generateThumbnail, true);
  assert.equal(submitted.backgroundMusic, "off");
  assert.equal(submitted.soundEffects, "off");
  assert.equal(submitted.captions.enabled, false);
  for (const field of ["style", "thumbnailCount", "videoIdentity", "generationSettings", "generationSnapshot"]) {
    assert.equal(field in submitted, false);
  }
  assert.equal("referenceThumbnailUrl" in await client.prepareJob({ ...record, "Thumb Reference URL": "" }, sisterSofia), false);
});

test("la tabla de sisterSofia tiene valor predeterminado y admite la variable de entorno", (t) => {
  const env = {
    DASHBOARD_USERNAME: "test", DASHBOARD_PASSWORD: "test",
    SESSION_SECRET: "test-session-secret-for-config-123",
    NOCODB_BASE_URL: "http://nocodb:8080", NOCODB_API_TOKEN: "test",
    NOCODB_TABLE_ID: "monk-table", AVATARFORGE_BASE_URL: "http://avatarforge:8000",
    AVATARFORGE_API_KEY: "test", NOCODB_SISTERSOFIA_TABLE_ID: "",
  };
  const before = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  Object.assign(process.env, env);
  assert.equal(loadConfig().nocodb.sisterSofiaTableId, "m1015gsicadsmgy");
  process.env.NOCODB_SISTERSOFIA_TABLE_ID = "sofia-table";
  assert.equal(loadConfig().nocodb.sisterSofiaTableId, "sofia-table");
});

test("forma el estado Done con día y mes", () => {
  assert.equal(
    completionStatus("America/Mexico_City", new Date("2026-11-15T18:00:00.000Z")),
    "Done 15/11",
  );
});

test("NocoDB v2 filtra Ready, ordena por Id y actualiza por PATCH", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if ((options?.method || "GET") === "PATCH") {
      return new Response('[{"Id":7}]', { status: 200 });
    }
    return new Response(JSON.stringify({ list: [record], pageInfo: {} }), { status: 200 });
  };

  try {
    const client = new NocoDbClient({
      baseUrl: "https://nocodb.example.com",
      token: "token",
      apiVersion: "v2",
      baseId: "base",
      tableId: "table",
      timeoutMs: 1_000,
    });
    assert.equal((await client.firstReady()).Id, 7);
    await client.updateRecord(7, { Status: "Processing", AvatarForgeJobId: "job-1" });

    const listUrl = new URL(requests[0].url);
    assert.equal(listUrl.pathname, "/api/v2/tables/table/records");
    assert.equal(listUrl.searchParams.get("where"), "(Status,eq,Ready)");
    assert.equal(listUrl.searchParams.get("sort"), "Id");
    assert.equal(requests[0].options.headers["xc-token"], "token");
    assert.deepEqual(JSON.parse(requests[1].options.body), [{
      Id: 7,
      Status: "Processing",
      AvatarForgeJobId: "job-1",
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NocoDB v3 usa baseId y separa id de fields", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if ((options?.method || "GET") === "PATCH") {
      return new Response('{"records":[{"id":7,"fields":{}}]}', { status: 200 });
    }
    return new Response(JSON.stringify({
      records: [{ id: 7, fields: { Title: "Monje German", Status: "Ready" } }],
      next: null,
    }), { status: 200 });
  };

  try {
    const client = new NocoDbClient({
      baseUrl: "https://nocodb.example.com",
      token: "token",
      apiVersion: "v3",
      baseId: "base-1",
      tableId: "table-1",
      timeoutMs: 1_000,
    });
    const found = await client.firstReady();
    assert.equal(found.Id, 7);
    assert.equal(found.Title, "Monje German");
    await client.updateRecord(7, { Status: "Processing" });
    assert.equal(new URL(requests[0].url).pathname, "/api/v3/data/base-1/table-1/records");
    assert.deepEqual(JSON.parse(requests[1].options.body), [{
      id: 7,
      fields: { Status: "Processing" },
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function memoryStore() {
  let value = null;
  return {
    async load() { return value; },
    async save(next) { value = structuredClone(next); },
  };
}

function fakeNoco(records) {
  return {
    async firstReady() {
      return records.filter((item) => item.Status === "Ready").sort((a, b) => a.Id - b.Id)[0] || null;
    },
    async firstProcessing() {
      return records.filter((item) => item.Status === "Processing").sort((a, b) => a.Id - b.Id)[0] || null;
    },
    async updateRecord(id, fields) {
      Object.assign(records.find((item) => item.Id === id), fields);
    },
  };
}

test("recupera en el arranque un bloqueo anterior de NocoDB y registra ambos errores", async (t) => {
  const stderr = t.mock.method(console, "error", () => {});
  const store = memoryStore();
  await store.save({ project: {
    id: "monje-german", phase: "halted", halted: true, stopReason: "operational",
    error: "No se pudo recuperar el estado: No se pudo conectar con nocodb:8080: fetch failed",
  } });
  let connected = false;
  t.mock.method(globalThis, "fetch", async () => {
    if (connected) return Response.json({ list: [] });
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" }) });
  });
  const orchestrator = new QueueOrchestrator({
    profile: monjeGerman,
    nocodb: new NocoDbClient({ baseUrl: "http://nocodb:8080", tableId: "table", apiVersion: "v2", token: "test" }),
    avatarforge: {},
    store,
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });
  t.after(() => orchestrator.shutdown());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await orchestrator.init();
  assert.equal(orchestrator.publicState().stopReason, "startup");
  assert.ok(orchestrator.publicState().nextCheckAt);
  const entries = stderr.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  assert.deepEqual(entries.map(({ event }) => event), ["queue.restored_error", "queue.halted"]);
  assert.equal(entries[1].code, "network_error");
  assert.match(entries[1].message, /GET nocodb:8080\/api\/v2\/tables\/table\/records: ENOTFOUND$/);

  connected = true;
  t.mock.timers.tick(15_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(orchestrator.publicState().phase, "idle");
  assert.equal(orchestrator.publicState().queueActive, false);
  assert.equal(orchestrator.publicState().error, null);
  assert.equal((await store.load()).project.halted, false);
});

test("Reintentar tras un error de arranque retoma el job Processing sin crearlo otra vez", async (t) => {
  t.mock.method(console, "error", () => {});
  const store = memoryStore();
  const rows = [{ ...record, Status: "Processing", AvatarForgeJobId: "existing-job" }];
  const orchestrator = new QueueOrchestrator({
    profile: monjeGerman,
    nocodb: { ...fakeNoco(rows), async firstProcessing() { throw new Error("Error temporal"); } },
    avatarforge: {},
    store,
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });
  t.after(() => orchestrator.shutdown());
  await orchestrator.init();
  orchestrator.nocodb = fakeNoco(rows);
  const resumed = await orchestrator.retry();
  assert.equal(resumed.phase, "monitoring");
  assert.equal(resumed.jobId, "existing-job");
  assert.equal((await store.load()).project.jobId, "existing-job");
});

test("un rechazo de AvatarForge queda en stderr y en el panel", async (t) => {
  const stderr = t.mock.method(console, "error", () => {});
  const client = new AvatarForgeClient({ baseUrl: "http://avatarforge:8000", apiKey: "mock" });
  t.mock.method(globalThis, "fetch", async () => Response.json({
    error: "Validation failed",
    details: ["voice.voiceSettings.top_p is not supported"],
    payload: { customScript: "guion privado" },
  }, { status: 400 }));
  const rows = [{ ...record }];
  const orchestrator = new QueueOrchestrator({
    profile: monjeGerman,
    nocodb: fakeNoco(rows),
    avatarforge: {
      async prepareJob(row) { return row; },
      createJob: client.createJob.bind(client),
    },
    store: memoryStore(),
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });

  await orchestrator.start();
  await waitFor(() => orchestrator.state.halted && !orchestrator.busy);
  assert.equal(stderr.mock.callCount(), 1);
  const [line] = stderr.mock.calls[0].arguments;
  const entry = JSON.parse(line);
  assert.equal(entry.event, "queue.halted");
  assert.equal(entry.profile, "monje-german");
  assert.equal(entry.phase, "creating");
  assert.equal(entry.recordId, record.Id);
  assert.equal(entry.status, 400);
  assert.equal(entry.message, orchestrator.publicState().error);
  assert.match(entry.message, /POST avatarforge:8000\/api\/v1\/jobs.*voiceSettings\.top_p/);
  assert.doesNotMatch(line, /guion privado|customScript|Authorization/);
  assert.equal(rows[0].Status, "Failed");
});

test("completa un job y continúa hasta que no existan Ready", async () => {
  const records = [{ ...record }];
  const orchestrator = new QueueOrchestrator({
    profile: monjeGerman,
    nocodb: fakeNoco(records),
    avatarforge: {
      async prepareJob(row) { return row; },
      async createJob() { return { jobId: "job-1", status: "queued" }; },
      async getJob() { return { id: "job-1", status: "completed" }; },
    },
    store: memoryStore(),
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });

  try {
    await orchestrator.start();
    await waitFor(() => orchestrator.state.phase === "monitoring");
    await orchestrator.poll();
    await waitFor(() => orchestrator.state.phase === "idle");
    assert.match(records[0].Status, /^Done \d{2}\/\d{2}$/);
    assert.equal(records[0].AvatarForgeJobId, "job-1");
  } finally {
    orchestrator.shutdown();
  }
});

test("failed detiene la cola, registra el fallo y no procesa el siguiente Ready", async (t) => {
  const stderr = t.mock.method(console, "error", () => {});
  const records = [{ ...record }, { ...record, Id: 8, Title: "Second" }];
  let created = 0;
  const orchestrator = new QueueOrchestrator({
    profile: monjeGerman,
    nocodb: fakeNoco(records),
    avatarforge: {
      async prepareJob(row) { return row; },
      async createJob() {
        created += 1;
        return { jobId: "job-1", status: "queued" };
      },
      async getJob() { return { id: "job-1", status: "failed", error: "Voice provider timed out" }; },
    },
    store: memoryStore(),
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });

  try {
    await orchestrator.start();
    await waitFor(() => orchestrator.state.phase === "monitoring");
    await orchestrator.poll();
    assert.equal(orchestrator.state.halted, true);
    assert.equal(records[0].Status, "Failed");
    assert.equal(records[1].Status, "Ready");
    assert.equal(created, 1);
    const entries = stderr.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
    assert.deepEqual(entries.map(({ event, jobId }) => [event, jobId]), [
      ["queue.job_failure_detail", "job-1"],
      ["queue.halted", "job-1"],
    ]);
    assert.equal(entries[0].message, "Voice provider timed out");
  } finally {
    orchestrator.shutdown();
  }
});

for (const action of ["checkHaltedJob", "retry"]) {
  test(`${action} reconoce un job completado manualmente y habilita Iniciar`, async () => {
    const records = [
      { ...record, Status: "Failed", AvatarForgeJobId: "job-1" },
      { ...record, Id: 8, Title: "Second" },
    ];
    const store = memoryStore();
    await store.save({
      version: 1,
      project: {
        id: "monje-german",
        phase: "halted",
        halted: true,
        stopReason: "terminal",
        recordId: 7,
        jobId: "job-1",
        jobStatus: "failed",
      },
    });
    const created = [];
    let status = "failed";
    const orchestrator = new QueueOrchestrator({
      profile: monjeGerman,
      nocodb: fakeNoco(records),
      avatarforge: {
        async prepareJob(row) { return row; },
        async getJob(id) {
          assert.equal(id, "job-1");
          return { id, status, completed_at: "2026-12-04T03:00:00.000Z" };
        },
        async retryJob() { assert.fail("No debe reintentar un job completado"); },
        async createJob(next) {
          created.push(next.Id);
          return { jobId: "job-2", status: "queued" };
        },
      },
      store,
      pollIntervalMs: 60_000,
      timezone: "America/Mexico_City",
    });

    try {
      await orchestrator.init();
      await orchestrator.checkHaltedJob();
      assert.equal(orchestrator.publicState().halted, true);
      assert.equal(records[0].Status, "Failed");

      status = "completed";
      await orchestrator[action]();
      assert.equal(records[0].Status, "Done 03/12");
      assert.equal(records[0].AvatarForgeJobId, "job-1");
      assert.equal(records[1].Status, "Ready");
      assert.deepEqual(created, []);
      assert.equal((await store.load()).project.halted, false);

      await orchestrator.start();
      await waitFor(() => orchestrator.state.phase === "monitoring");
      assert.deepEqual(created, [8]);
    } finally {
      orchestrator.shutdown();
    }
  });
}
