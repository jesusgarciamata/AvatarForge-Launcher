import { ApiError } from "./api-error.js";
import { logError } from "./logger.js";

const WAITING_STATUSES = new Set(["queued", "running", "paused", "pausing"]);
const FAILED_STATUSES = new Set(["failed", "canceled", "cancelled"]);
const STARTUP_RETRY_MS = 15_000;

function isoNow() {
  return new Date().toISOString();
}

function completionStatus(timezone, date = new Date()) {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    day: "2-digit",
    month: "2-digit",
  }).format(date);
  return `Done ${formatted}`;
}

function jobStatus(job) {
  return String(job?.status || "").trim().toLowerCase();
}

function completionDate(job) {
  const date = new Date(job.completed_at ?? NaN);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

export class QueueOrchestrator {
  constructor({ nocodb, avatarforge, profile, jobIdField = "AvatarForgeJobId", store, pollIntervalMs, timezone }) {
    this.nocodb = nocodb;
    this.avatarforge = avatarforge;
    this.profile = profile;
    this.jobIdField = jobIdField;
    this.store = store;
    this.pollIntervalMs = pollIntervalMs;
    this.timezone = timezone;
    this.timer = null;
    this.stopping = false;
    this.busy = false;
    this.state = this.emptyState();
  }

  emptyState() {
    return {
      id: this.profile.id,
      name: this.profile.name,
      phase: "idle",
      queueActive: false,
      halted: false,
      stopReason: null,
      message: "Listo para iniciar",
      recordId: null,
      title: null,
      jobId: null,
      jobStatus: null,
      lastCheckedAt: null,
      nextCheckAt: null,
      error: null,
      updatedAt: isoNow(),
    };
  }

  publicState() {
    return { ...this.state, busy: this.busy };
  }

  logError(event, error, context = {}) {
    logError(event, error, {
      profile: this.profile.id,
      phase: this.state.phase,
      recordId: this.state.recordId,
      jobId: this.state.jobId,
      jobStatus: this.state.jobStatus,
      ...context,
    });
  }

  async persist(state = this.state) {
    state.updatedAt = isoNow();
    await this.store.save({ version: 1, project: state, updatedAt: state.updatedAt });
  }

  async init() {
    const saved = await this.store.load();
    if (saved?.project?.id === this.profile.id) {
      this.state = { ...this.emptyState(), ...saved.project };
    }

    if (this.state.halted) {
      this.logError("queue.restored_error", this.state.error || "Cola detenida", { reason: this.state.stopReason });
      if (this.isStartupBlocked()) await this.recoverStartup();
      return;
    }
    if (this.state.phase === "creating" && !this.state.jobId) {
      await this.halt("El envío quedó sin confirmar. Revisa la cola de AvatarForge antes de reintentar", "submission");
      return;
    }
    if (this.state.queueActive) {
      this.defer(() => this.runLoop(), 0);
      return;
    }

    await this.recoverStartup();
  }

  isStartupBlocked() {
    return this.state.stopReason === "startup" ||
      (this.state.stopReason === "operational" && this.state.recordId == null && !this.state.jobId &&
        this.state.error?.startsWith("No se pudo recuperar el estado: "));
  }

  async recoverStartup() {
    if (this.busy || this.stopping) return;
    this.busy = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;

    try {
      let processing;
      try {
        processing = await this.nocodb.firstProcessing();
      } catch (error) {
        const transient = error.code === "network_error" || error.status === 429 || error.status >= 500;
        await this.halt(`No se pudo recuperar el estado: ${error.message}`, "startup", null, error);
        if (transient && !this.stopping) {
          this.state.message = "NocoDB no responde. Se volverá a intentar automáticamente";
          this.scheduleCheck(STARTUP_RETRY_MS, "queue.startup_retry_error", () => this.recoverStartup());
        }
        return;
      }

      if (this.stopping) return;
      if (!processing) {
        if (this.state.halted) await this.finishQueue("Conexión con NocoDB recuperada. Listo para iniciar");
        return;
      }
      const jobId = String(processing[this.jobIdField] || "").trim();
      if (!jobId) {
        await this.halt(`El registro Processing no tiene ${this.jobIdField}`, "operational", processing);
        return;
      }
      const nextState = {
        ...this.emptyState(),
        phase: "monitoring",
        queueActive: true,
        message: "Monitoreo recuperado después del reinicio",
        recordId: processing.Id,
        title: processing.Title || null,
        jobId,
        jobStatus: "unknown",
      };
      await this.persist(nextState);
      this.state = nextState;
      this.schedulePoll(0);
    } finally {
      this.busy = false;
    }
  }

  async start() {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.profile.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (this.state.halted) {
      throw new ApiError(`${this.profile.name} está detenido. Verifica el job en AvatarForge o usa Reintentar`, {
        status: 409,
        code: "project_halted",
      });
    }

    this.busy = true;
    try {
      const nextState = {
        ...this.emptyState(),
        queueActive: true,
        phase: "starting",
        message: "Buscando el primer registro Ready",
      };
      await this.persist(nextState);
      this.state = nextState;
      this.defer(() => this.runLoop(), 0);
    } finally {
      this.busy = false;
    }
    return this.publicState();
  }

  async runLoop() {
    if (this.stopping || this.busy || !this.state.queueActive || this.state.halted) return;
    this.busy = true;
    try {
      if (this.state.jobId) {
        if (this.state.phase === "syncing") {
          await this.nocodb.updateRecord(this.state.recordId, {
            Status: "Processing",
            [this.jobIdField]: this.state.jobId,
          });
          this.state.phase = "monitoring";
          this.state.message = "Job creado. Esperando el siguiente control";
          await this.persist();
        }
        this.schedulePoll(this.state.phase === "completing" ? 0 : this.pollIntervalMs);
        return;
      }

      const processing = await this.nocodb.firstProcessing();
      if (processing) {
        const jobId = String(processing[this.jobIdField] || "").trim();
        if (!jobId) {
          await this.halt(`El registro Processing no tiene ${this.jobIdField}`, "operational", processing);
          return;
        }
        this.state = {
          ...this.state,
          phase: "monitoring",
          recordId: processing.Id,
          title: processing.Title || null,
          jobId,
          jobStatus: "unknown",
          message: "Continuando el job que ya estaba Processing",
          error: null,
        };
        await this.persist();
        this.schedulePoll(0);
        return;
      }

      const record = await this.nocodb.firstReady();
      if (!record) {
        await this.finishQueue("No quedan registros Ready");
        return;
      }

      if (record.Id == null || record.Id === "") {
        await this.halt("NocoDB devolvió un registro Ready sin Id", "operational");
        return;
      }
      if (!Object.hasOwn(record, this.jobIdField)) {
        await this.halt(`Falta la columna ${this.jobIdField} en NocoDB. Créala o configura NOCODB_JOB_ID_FIELD`, "operational");
        return;
      }
      if (record[this.jobIdField]) {
        await this.halt(`La fila Ready ya tiene ${this.jobIdField}. Verifica el job existente antes de volver a enviarla`, "operational");
        return;
      }
      let payload;
      try {
        payload = await this.avatarforge.prepareJob(record, this.profile);
      } catch (error) {
        await this.halt(error.message, "operational", record, error);
        return;
      }
      this.state = {
        ...this.state,
        phase: "creating",
        recordId: record.Id,
        title: record.Title || null,
        jobId: null,
        jobStatus: null,
        message: "Creando job en AvatarForge",
        error: null,
      };
      await this.persist();

      let created;
      try {
        created = await this.avatarforge.createJob(payload);
      } catch (error) {
        try {
          await this.nocodb.updateRecord(record.Id, { Status: "Failed" });
        } catch (updateError) {
          error.message = `${error.message}. Tampoco se pudo marcar Failed: ${updateError.message}`;
        }
        await this.halt(error.message, "submission", record, error);
        return;
      }

      this.state.phase = "syncing";
      this.state.jobId = created.jobId;
      this.state.jobStatus = created.status || "queued";
      this.state.message = "AvatarForge aceptó el job. Actualizando NocoDB";
      await this.persist();

      await this.nocodb.updateRecord(record.Id, {
        Status: "Processing",
        [this.jobIdField]: created.jobId,
      });

      this.state.phase = "monitoring";
      this.state.message = "Job creado. Próxima consulta programada";
      await this.persist();
      this.schedulePoll(this.pollIntervalMs);
    } catch (error) {
      await this.halt(error.message, "operational", null, error);
    } finally {
      this.busy = false;
    }
  }

  schedulePoll(delayMs) {
    this.scheduleCheck(delayMs, "queue.poll_unhandled", () => this.poll());
  }

  scheduleCheck(delayMs, event, callback) {
    if (this.stopping) return;
    if (this.timer) clearTimeout(this.timer);
    const next = new Date(Date.now() + delayMs);
    this.state.nextCheckAt = next.toISOString();
    this.timer = setTimeout(() => {
      this.timer = null;
      callback().catch((error) => this.logError(event, error));
    }, delayMs);
  }

  async poll() {
    if (this.stopping || this.busy || !this.state.queueActive || this.state.halted || !this.state.jobId) return;
    this.busy = true;
    try {
      const job = await this.avatarforge.getJob(this.state.jobId);
      const status = jobStatus(job);
      this.state.lastCheckedAt = isoNow();
      this.state.nextCheckAt = null;
      this.state.jobStatus = status || "unknown";
      this.state.error = null;

      if (WAITING_STATUSES.has(status)) {
        if (status === "paused") {
          await this.halt("El job está pausado en AvatarForge. Usa Reintentar para reanudarlo", "operational");
          return;
        }
        this.state.message = `AvatarForge: ${status}. Consultando el mismo job`;
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
        return;
      }

      if (status === "completed") {
        this.state.phase = "completing";
        this.state.message = "Job completado. Actualizando NocoDB";
        await this.persist();
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: completionStatus(this.timezone, completionDate(job)),
          [this.jobIdField]: this.state.jobId,
        });

        this.state.phase = "advancing";
        this.state.message = "Job finalizado. Buscando el siguiente Ready";
        this.state.recordId = null;
        this.state.title = null;
        this.state.jobId = null;
        this.state.jobStatus = null;
        await this.persist();
        this.defer(() => this.runLoop(), 0);
        return;
      }

      if (FAILED_STATUSES.has(status)) {
        if (typeof job.error === "string" && job.error.trim()) {
          this.logError("queue.job_failure_detail", job.error);
        }
        await this.halt(`AvatarForge terminó con estado ${status}. No se procesará el siguiente registro`, "terminal");
        try {
          await this.nocodb.updateRecord(this.state.recordId, { Status: "Failed", [this.jobIdField]: this.state.jobId });
        } catch (error) {
          this.logError("queue.mark_failed_error", error);
          this.state.error += `. NocoDB no pudo guardar Failed: ${error.message}`;
          await this.persist();
        }
        return;
      }

      await this.halt(`AvatarForge devolvió un estado no reconocido: ${status || "vacío"}`, "operational");
    } catch (error) {
      this.state.lastCheckedAt = isoNow();
      this.state.error = error.message;
      if ([401, 403, 404].includes(error.status)) {
        await this.halt(error.message, "operational", null, error);
      } else {
        this.logError("queue.poll_error", error);
        this.state.message = "La consulta falló. Se reintentará en el siguiente intervalo";
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
      }
    } finally {
      this.busy = false;
    }
  }

  async recoverCompletedJob(job) {
    await this.nocodb.updateRecord(this.state.recordId, {
      Status: completionStatus(this.timezone, completionDate(job)),
      [this.jobIdField]: this.state.jobId,
    });
    await this.finishQueue(
      `Job completado en AvatarForge. Selecciona ${this.profile.name} y pulsa Iniciar para continuar`,
      { lastCheckedAt: isoNow() },
    );
  }

  async checkHaltedJob() {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.profile.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (!this.state.halted || !this.state.jobId || this.state.recordId == null) {
      throw new ApiError("No hay un job detenido que verificar", { status: 409, code: "no_halted_job" });
    }

    this.busy = true;
    try {
      const job = await this.avatarforge.getJob(this.state.jobId);
      const status = jobStatus(job);
      this.state.lastCheckedAt = isoNow();
      if (status === "completed") {
        await this.recoverCompletedJob(job);
      } else {
        this.state.jobStatus = status || "unknown";
        this.state.error = `AvatarForge reporta ${status || "un estado desconocido"}. La cola sigue detenida.`;
        if (!WAITING_STATUSES.has(status)) this.logError("queue.check_error", this.state.error);
        await this.persist();
      }
    } finally {
      this.busy = false;
    }
    return this.publicState();
  }

  async retry() {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.profile.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (!this.state.halted) {
      throw new ApiError(`${this.profile.name} no está detenido`, { status: 409, code: "not_halted" });
    }

    if (this.isStartupBlocked()) {
      await this.recoverStartup();
      return this.publicState();
    }

    this.busy = true;
    try {
      const job = this.state.jobId ? await this.avatarforge.getJob(this.state.jobId) : null;
      const status = jobStatus(job);
      if (status === "completed") {
        await this.recoverCompletedJob(job);
        return this.publicState();
      }
      if (job && !WAITING_STATUSES.has(status) && !FAILED_STATUSES.has(status)) {
        throw new ApiError("No se reconoce el estado actual del job en AvatarForge", {
          status: 409,
          code: "unknown_job_status",
        });
      }
      if (this.state.jobId) {
        if (FAILED_STATUSES.has(status)) await this.avatarforge.retryJob(this.state.jobId);
        if (status === "paused") await this.avatarforge.resumeJob(this.state.jobId);
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: "Processing",
          [this.jobIdField]: this.state.jobId,
        });
        this.state.halted = false;
        this.state.stopReason = null;
        this.state.queueActive = true;
        this.state.phase = "monitoring";
        this.state.jobStatus = "unknown";
        this.state.error = null;
        this.state.message = "Monitoreo reanudado";
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
        return this.publicState();
      }

      if (this.state.stopReason === "submission" && this.state.recordId != null) {
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: "Ready",
        });
      }
      this.state = {
        ...this.emptyState(),
        queueActive: true,
        phase: "starting",
        message: "Reintento manual solicitado",
      };
      await this.persist();
      this.defer(() => this.runLoop(), 0);
      return this.publicState();
    } finally {
      this.busy = false;
    }
  }

  async halt(message, reason, record = null, error = message) {
    this.logError("queue.halted", error, {
      reason,
      recordId: record?.Id ?? this.state.recordId,
    });
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state = {
      ...this.state,
      phase: "halted",
      queueActive: false,
      halted: true,
      stopReason: reason,
      message: "Proceso detenido",
      recordId: record?.Id ?? this.state.recordId,
      title: record?.Title ?? this.state.title,
      nextCheckAt: null,
      error: message,
    };
    await this.persist();
  }

  async finishQueue(message, details = {}) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const nextState = { ...this.emptyState(), message, ...details };
    await this.persist(nextState);
    this.state = nextState;
  }

  defer(callback, delayMs) {
    setTimeout(() => {
      Promise.resolve().then(callback).catch((error) => this.logError("queue.task_unhandled", error));
    }, delayMs);
  }

  shutdown() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

export { completionStatus };
