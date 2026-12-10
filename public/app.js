const elements = {
  checkbox: document.querySelector("#monje-german-check"),
  status: document.querySelector("#status"),
  title: document.querySelector("#current-title"),
  jobId: document.querySelector("#job-id"),
  message: document.querySelector("#message"),
  error: document.querySelector("#error"),
  start: document.querySelector("#start"),
  check: document.querySelector("#check"),
  retry: document.querySelector("#retry"),
  lastCheck: document.querySelector("#last-check"),
  nextCheck: document.querySelector("#next-check"),
  connection: document.querySelector("#connection"),
};

let actionPending = false;
let stoppedProject = null;

const phaseLabels = {
  idle: "En espera",
  starting: "Iniciando",
  creating: "Creando job",
  syncing: "Sincronizando",
  monitoring: "Procesando",
  completing: "Finalizando",
  advancing: "Siguiente registro",
  halted: "Detenido",
};

function formatDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(date);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && body.code === "unauthorized") {
    location.href = "/login";
    throw new Error("Sesión finalizada");
  }
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function render(project) {
  stoppedProject = project.halted ? project : null;
  const phase = project.phase || "idle";
  elements.status.textContent = phaseLabels[phase] || phase;
  elements.status.className = `status status-${phase}`;
  elements.title.textContent = project.title || "Sin trabajo activo";
  elements.jobId.textContent = project.jobId ? `Job: ${project.jobId}` : "";
  elements.message.textContent = project.message || "";
  elements.error.hidden = !project.error;
  elements.error.textContent = project.error || "";
  elements.lastCheck.textContent = formatDate(project.lastCheckedAt) || "Todavía no realizada";
  elements.nextCheck.textContent = formatDate(project.nextCheckAt) || "Sin programar";

  const running = project.queueActive || project.busy;
  elements.start.disabled = running || project.halted;
  elements.checkbox.disabled = running || project.halted;
  elements.retry.hidden = !project.halted;
  elements.retry.disabled = project.busy || actionPending;
  elements.check.hidden = !project.halted || !project.jobId || project.recordId == null;
  elements.check.disabled = project.busy || actionPending;
}

async function refresh() {
  try {
    const body = await api("/api/projects", { method: "GET", headers: {} });
    render(body.projects[0]);
    elements.connection.textContent = "Conectado";
    elements.connection.classList.add("connection-ok");
  } catch (error) {
    elements.connection.textContent = "Sin conexión";
    elements.connection.classList.remove("connection-ok");
    elements.error.hidden = false;
    elements.error.textContent = error.message;
  }
}

elements.start.addEventListener("click", async () => {
  if (!elements.checkbox.checked) {
    elements.error.hidden = false;
    elements.error.textContent = "Selecciona Monje German antes de iniciar.";
    elements.checkbox.focus();
    return;
  }
  elements.start.disabled = true;
  try {
    const body = await api("/api/projects/start", {
      method: "POST",
      body: JSON.stringify({ projectIds: ["monje-german"] }),
    });
    render(body.project);
  } catch (error) {
    elements.error.hidden = false;
    elements.error.textContent = error.message;
  } finally {
    await refresh();
  }
});

async function runRecovery(action) {
  if (actionPending) return;
  actionPending = true;
  elements.check.disabled = true;
  elements.retry.disabled = true;
  try {
    const body = await api(`/api/projects/monje-german/${action}`, { method: "POST", body: "{}" });
    actionPending = false;
    render(body.project);
  } catch (error) {
    actionPending = false;
    await refresh();
    elements.error.hidden = false;
    elements.error.textContent = error.message;
  }
}

elements.check.addEventListener("click", () => runRecovery("check"));

elements.retry.addEventListener("click", () => {
  const prompt = stoppedProject?.stopReason === "submission"
    ? "Confirma que revisaste AvatarForge y que el envío anterior no creó un job para esta fila."
    : "¿Quieres reintentar la operación que quedó detenida?";
  if (confirm(prompt)) return runRecovery("retry");
});

refresh();
setInterval(refresh, 15_000);
