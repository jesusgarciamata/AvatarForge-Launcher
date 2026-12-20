const rows = new Map();
const container = document.querySelector("#project-rows");
const template = document.querySelector("#project-row");
const startButton = document.querySelector("#start");
const connection = document.querySelector("#connection");
const globalError = document.querySelector("#error");
let starting = false;
let refreshing = false;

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
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("es-MX", { dateStyle: "short", timeStyle: "medium" }).format(date);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && body.code === "unauthorized") {
    location.href = "/login";
    throw new Error("Sesión finalizada");
  }
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function showError(message) {
  globalError.textContent = message || "";
  globalError.hidden = !message;
}

function selectedIds() {
  return [...rows].filter(([, row]) => row.checkbox.checked && !row.checkbox.disabled).map(([id]) => id);
}

function updateStart() {
  startButton.disabled = starting || !selectedIds().length;
}

function createRow(project) {
  const fragment = template.content.cloneNode(true);
  const row = Object.fromEntries([...fragment.querySelectorAll("[data-field]")].map((element) => [element.dataset.field, element]));
  row.checkbox.setAttribute("aria-label", `Seleccionar ${project.name}`);
  row.checkbox.addEventListener("change", updateStart);
  row.check.addEventListener("click", () => runRecovery(project.id, "check"));
  row.retry.addEventListener("click", () => {
    const prompt = row.project.stopReason === "submission"
      ? "Confirma que revisaste AvatarForge y que el envío anterior no creó un job para esta fila."
      : `¿Quieres reintentar la operación de ${row.project.name}?`;
    if (confirm(prompt)) runRecovery(project.id, "retry");
  });
  rows.set(project.id, row);
  container.append(fragment);
  return row;
}

function render(project) {
  const row = rows.get(project.id) || createRow(project);
  row.project = project;
  row.name.textContent = project.name;
  const phase = project.phase || "idle";
  row.status.textContent = phaseLabels[phase] || phase;
  row.status.className = `status status-${phase}`;
  row.title.textContent = project.title || "Sin trabajo activo";
  row.jobId.textContent = project.jobId ? `Job: ${project.jobId}` : "";
  row.message.textContent = project.message || "";
  row.error.hidden = !project.error;
  row.error.textContent = project.error || "";
  row.times.textContent = [
    project.lastCheckedAt && `Última consulta: ${formatDate(project.lastCheckedAt)}`,
    project.nextCheckAt && `Próxima: ${formatDate(project.nextCheckAt)}`,
  ].filter(Boolean).join(" · ");
  const running = project.queueActive || project.busy;
  row.checkbox.disabled = running || project.halted || !!row.pending;
  if (row.checkbox.disabled) row.checkbox.checked = false;
  row.retry.hidden = !project.halted;
  row.check.hidden = !project.halted || !project.jobId || project.recordId == null;
  row.retry.disabled = row.check.disabled = project.busy || !!row.pending;
  updateStart();
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const body = await api("/api/projects");
    for (const project of body.projects) render(project);
    connection.textContent = "Conectado";
    connection.classList.add("connection-ok");
  } catch (error) {
    connection.textContent = "Sin conexión";
    connection.classList.remove("connection-ok");
    showError(error.message);
  } finally {
    refreshing = false;
  }
}

startButton.addEventListener("click", async () => {
  const projectIds = selectedIds();
  if (starting || !projectIds.length) return;
  starting = true;
  updateStart();
  showError("");
  try {
    const body = await api("/api/projects/start", { method: "POST", body: JSON.stringify({ projectIds }) });
    for (const result of body.results) render(result.project);
    showError(body.results.filter((result) => result.error).map((result) => `${result.project.name}: ${result.error}`).join(" | "));
  } catch (error) {
    showError(error.message);
  } finally {
    starting = false;
    await refresh();
    updateStart();
  }
});

async function runRecovery(id, action) {
  const row = rows.get(id);
  if (row.pending) return;
  row.pending = true;
  render(row.project);
  showError("");
  try {
    const body = await api(`/api/projects/${id}/${action}`, { method: "POST", body: "{}" });
    row.project = body.project;
  } catch (error) {
    showError(`${row.project.name}: ${error.message}`);
  } finally {
    row.pending = false;
    render(row.project);
    await refresh();
  }
}

refresh();
setInterval(refresh, 15_000);
