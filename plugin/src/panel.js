// The panel: sign-in, the composer, the job list, and the small settings and history screens.

const { entrypoints } = require("uxp");

const { createAuth, SignInRequiredError, RESOURCE } = require("./oauth.js");
const { createMcpClient } = require("./mcp.js");
const { createHiggsfield, CancelledError } = require("./higgsfield.js");
const { planCapture, captureSize, featherFor, parseRatio } = require("./geometry.js");
const { base64Encode } = require("./sha256.js");
const { imageSize, fitInside } = require("./imagesize.js");
const ps = require("./ps.js");
const { tokenStorage, randomBytes, openInBrowser, settings } = require("./platform.js");
const manifest = require("../manifest.json");

const PROJECT_URL = "https://github.com/koan-shdw/higgsfield-photoshop-plugin";
const LIBRARY_URL = "https://higgsfield.ai/";
const MAX_SEND_SIDE = 2048; // longest side of anything sent to a model, in pixels
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;
const HISTORY_LIMIT = 50;
const THUMBNAIL_TILE = 52; // matches .reference in style.css
const log = (...parts) => (typeof window.hfLog === "function" ? window.hfLog(...parts) : undefined);
const PREFERRED_MODELS = { image: ["nano_banana_3", "nano_banana_pro"], video: [] };
const PLACEABLE = /\.(png|jpe?g|webp)(?:$|\?)/i;

const auth = createAuth({ fetch, storage: tokenStorage, randomBytes });
const mcp = createMcpClient({
  fetch,
  url: RESOURCE,
  auth,
  clientInfo: { name: "higgsfield-photoshop-plugin", version: manifest.version },
});
const higgsfield = createHiggsfield({ mcp, fetch });

const state = {
  kind: settings.get("kind", "image"),
  models: { image: settings.get("models.image", []), video: settings.get("models.video", []) },
  selected: settings.get("selected", {}),
  choices: settings.get("choices", {}),
  count: settings.get("count", 1),
  ratio: settings.get("ratio", { image: "auto", video: "auto" }),
  sendCanvas: settings.get("sendCanvas", true),
  useUnlimited: settings.get("useUnlimited", false),
  references: [],
  jobs: [],
  balance: null,
  signInUrl: null,
};

let nextLocalId = 1;
let photoshopQueue = Promise.resolve();

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------------------------
// Small helpers

function show(element, visible) {
  if (visible) element.classList.remove("hidden");
  else element.classList.add("hidden");
}

function showView(name) {
  for (const view of ["signin", "main", "menu", "history"]) show($(`view-${view}`), view === name);
}

function setMessage(id, text, isError) {
  const element = $(id);
  element.textContent = text || "";
  if (isError) element.classList.add("error");
  else element.classList.remove("error");
}

function readable(error) {
  if (!error) return "Something went wrong.";
  const text = String(error.message || error);
  if (/host is in a modal state|modal state/i.test(text)) {
    return "Photoshop is busy with something else. Finish or cancel it, then try again.";
  }
  if (/network|failed to fetch|ENOTFOUND|ECONN/i.test(text)) {
    return "Could not reach Higgsfield. Check your internet connection and try again.";
  }
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function pretty(value) {
  const text = String(value);
  if (/^\d+(\.\d+)?k$/i.test(text)) return text.toUpperCase();
  if (/^\d+p$/i.test(text) || /^\d+:\d+$/.test(text)) return text;
  const spaced = text.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatCredits(credits) {
  const whole = Math.floor(credits);
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function elapsed(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function newController() {
  if (typeof AbortController !== "undefined") return new AbortController();
  // Older runtimes: a plain flag still lets the job stop between steps.
  const signal = { aborted: false, addEventListener() {} };
  return { signal, abort: () => (signal.aborted = true) };
}

/** Photoshop runs one modal task at a time, so the panel's own tasks take turns. */
function inPhotoshop(task) {
  const run = photoshopQueue.then(task, task);
  photoshopQueue = run.catch(() => {});
  return run;
}

/**
 * Fills a picker. Options are [{ value, label }].
 *
 * The picker element is rebuilt each time: Photoshop does not refresh the label of an existing
 * picker when its options are swapped. The chosen value is taken from the option list by
 * position rather than read back from the element, for the same reason.
 */
function fillPicker(picker, options, value, onChange) {
  const fresh = document.createElement("sp-picker");
  for (const name of ["id", "class", "size"]) {
    const attribute = picker.getAttribute(name);
    if (attribute !== null) fresh.setAttribute(name, attribute);
  }
  const menu = document.createElement("sp-menu");
  menu.setAttribute("slot", "options");
  let index = options.findIndex((option) => option.value === value);
  if (index === -1) index = 0;
  options.forEach((option, position) => {
    const item = document.createElement("sp-menu-item");
    item.setAttribute("value", option.value);
    item.textContent = option.label;
    if (position === index) item.setAttribute("selected", "");
    menu.appendChild(item);
  });
  fresh.appendChild(menu);
  fresh.addEventListener("change", () => {
    const selectedIndex = fresh.selectedIndex;
    let chosen;
    if (typeof selectedIndex === "number" && selectedIndex >= 0 && options[selectedIndex]) {
      chosen = options[selectedIndex].value;
    } else if (options.some((option) => option.value === fresh.value)) {
      chosen = fresh.value;
    }
    if (chosen !== undefined && onChange) onChange(chosen);
  });
  if (picker.parentNode) picker.parentNode.replaceChild(fresh, picker);
  return fresh;
}

// ---------------------------------------------------------------------------------------------
// Sign-in

async function showSignIn(message) {
  mcp.reset();
  const pending = await auth.hasPendingSignIn();
  show($("signin-start"), !pending);
  show($("signin-finish"), pending);
  setMessage("signin-message", message || "", false);
  showView("signin");
}

async function startSignIn() {
  setMessage("signin-message", "", false);
  try {
    const { url } = await auth.beginSignIn();
    state.signInUrl = url;
    show($("signin-start"), false);
    show($("signin-finish"), true);
    $("signin-code").value = "";
    await openInBrowser(url, "Opening Higgsfield in your browser so you can sign in.");
  } catch (error) {
    setMessage("signin-message", readable(error), true);
  }
}

async function finishSignIn() {
  setMessage("signin-message", "Connecting…", false);
  try {
    await auth.finishSignIn($("signin-code").value);
    $("signin-code").value = "";
    state.signInUrl = null;
    await enterMain();
  } catch (error) {
    setMessage("signin-message", readable(error), true);
  }
}

async function cancelSignIn() {
  await auth.cancelSignIn();
  state.signInUrl = null;
  await showSignIn("");
}

async function signOut() {
  for (const job of state.jobs) job.controller.abort();
  state.jobs = [];
  await auth.signOut();
  mcp.reset();
  state.balance = null;
  await showSignIn("You are signed out.");
}

/** Shared error handling: an ended sign-in sends the user back to the Connect screen. */
function handleError(error, messageId) {
  log("error", messageId, String((error && error.stack) || error));
  if (error instanceof SignInRequiredError || (error && error.name === "SignInRequiredError")) {
    showSignIn(error.message);
    return;
  }
  setMessage(messageId, readable(error), true);
}

// ---------------------------------------------------------------------------------------------
// Models and settings

function modelsForKind() {
  return state.models[state.kind] || [];
}

function currentModel() {
  const models = modelsForKind();
  if (!models.length) return null;
  const wanted = state.selected[state.kind];
  return (
    models.find((model) => model.id === wanted) ||
    PREFERRED_MODELS[state.kind].map((id) => models.find((model) => model.id === id)).find(Boolean) ||
    models[0]
  );
}

function concreteRatios(model) {
  return (model.ratios || []).filter((label) => parseRatio(label));
}

function chosenRatio(model) {
  const wanted = state.ratio[state.kind];
  return wanted !== "auto" && concreteRatios(model).includes(wanted) ? wanted : "auto";
}

function chosenParam(model, param) {
  const saved = (state.choices[model.id] || {})[param.name];
  if (saved !== undefined && (saved === "" || param.options.includes(saved))) return saved;
  return param.default !== null && param.options.includes(param.default) ? param.default : "";
}

function addOption(container, caption, options, value, onChange) {
  const wrapper = document.createElement("div");
  wrapper.className = "option";
  const label = document.createElement("span");
  label.className = "caption";
  label.textContent = caption;
  const picker = document.createElement("sp-picker");
  picker.setAttribute("size", "s");
  picker.className = "wide";
  wrapper.appendChild(label);
  wrapper.appendChild(picker);
  container.appendChild(wrapper);
  fillPicker(picker, options, value, onChange);
}

function renderComposer() {
  const isVideo = state.kind === "video";
  if (isVideo) {
    $("tab-video").classList.add("tab-active");
    $("tab-image").classList.remove("tab-active");
  } else {
    $("tab-image").classList.add("tab-active");
    $("tab-video").classList.remove("tab-active");
  }
  $("prompt").setAttribute("placeholder", isVideo ? "Describe the motion and the shot" : "Describe the change, or what to make");
  $("generate").textContent = isVideo ? "Generate video" : "Generate";

  const models = modelsForKind();
  const model = currentModel();
  fillPicker(
    $("model"),
    models.length
      ? models.map((item) => ({ value: item.id, label: item.name }))
      : [{ value: "", label: "Loading models…" }],
    model ? model.id : "",
    (id) => {
      state.selected[state.kind] = id;
      settings.set("selected", state.selected);
      renderComposer();
    }
  );

  const options = $("options");
  while (options.firstChild) options.removeChild(options.firstChild);
  if (model) {
    if (!isVideo) {
      addOption(
        options,
        "Images",
        [1, 2, 3, 4].map((count) => ({ value: String(count), label: String(count) })),
        String(state.count),
        (value) => {
          state.count = Number(value);
          settings.set("count", state.count);
          scheduleEstimate();
        }
      );
    }
    const ratios = concreteRatios(model);
    if (ratios.length) {
      addOption(
        options,
        "Shape",
        [{ value: "auto", label: "Match canvas" }, ...ratios.map((label) => ({ value: label, label }))],
        chosenRatio(model),
        (value) => {
          state.ratio[state.kind] = value;
          settings.set("ratio", state.ratio);
          updateTarget();
          scheduleEstimate();
        }
      );
    }
    for (const param of model.params) {
      const choices = param.options.map((option) => ({
        value: option,
        label: param.name === "duration" ? `${option} s` : pretty(option),
      }));
      if (param.default === null) choices.unshift({ value: "", label: "Default" });
      addOption(options, param.label, choices, chosenParam(model, param), (value) => {
        state.choices[model.id] = { ...(state.choices[model.id] || {}), [param.name]: value };
        settings.set("choices", state.choices);
        scheduleEstimate();
      });
    }
  }

  show($("send-canvas-row"), !isVideo && Boolean(model && model.referenceRole));
  $("send-canvas").checked = state.sendCanvas;
  for (const id of ["add-image", "add-layer"]) {
    if (isVideo || !model || !model.referenceRole) $(id).classList.add("disabled");
    else $(id).classList.remove("disabled");
  }
  renderReferences();
  updateTarget();
  scheduleEstimate();
}

let estimateTimer = null;
let estimateRun = 0;

/** Shows what the next generation will cost. Asking Higgsfield for a price is free. */
function scheduleEstimate() {
  const element = $("estimate");
  clearTimeout(estimateTimer);
  const run = ++estimateRun;
  const model = currentModel();
  if (!model) {
    element.textContent = "";
    return;
  }
  if (state.useUnlimited && model.supportsUnlimited) {
    element.textContent = "Uses your Unlimited allowance";
    return;
  }
  const kind = state.kind;
  estimateTimer = setTimeout(async () => {
    const forced = chosenRatio(model);
    const ratios = concreteRatios(model);
    const params = { model: model.id, prompt: "estimate", ...settingsFor(model) };
    if (ratios.length) params.aspect_ratio = forced !== "auto" ? forced : ratios.includes("1:1") ? "1:1" : ratios[0];
    if (kind === "image") params.count = state.count;
    let credits = null;
    try {
      credits = await higgsfield.estimate(kind, params);
    } catch (error) {
      credits = null;
    }
    if (run !== estimateRun) return; // the settings changed while waiting
    element.textContent = credits === null ? "" : `About ${Math.round(credits * 100) / 100} ${credits === 1 ? "credit" : "credits"}`;
  }, 500);
}

/** Tells the user what part of the document the next generation will use. */
function updateTarget() {
  const element = $("target");
  const model = currentModel();
  let doc = null;
  try {
    doc = ps.describeActiveDocument();
  } catch (error) {
    doc = null;
  }
  if (!model) {
    element.textContent = "";
    return;
  }
  if (!doc) {
    element.textContent = state.kind === "video" ? "Open an image first" : "No document: opens a new one";
    return;
  }
  const forced = chosenRatio(model);
  const plan = planCapture({
    document: doc,
    selection: doc.selection,
    ratios: model.ratios,
    forcedRatio: forced === "auto" ? null : forced,
  });
  const area = doc.selection ? "Selection" : "Canvas";
  element.textContent = plan.ratioLabel ? `${area} · ${plan.ratioLabel}` : area;
}

async function loadModels(force) {
  const kinds = ["image", "video"];
  for (const kind of kinds) {
    if (!force && state.models[kind].length && Date.now() - settings.get(`models.${kind}.at`, 0) < 6 * 60 * 60 * 1000) {
      continue;
    }
    const models = await higgsfield.listModels(kind);
    log("models", kind, models.length);
    if (models.length) {
      state.models[kind] = models;
      settings.set(`models.${kind}`, models);
      settings.set(`models.${kind}.at`, Date.now());
    }
    if (kind === state.kind) renderComposer();
  }
}

async function refreshBalance() {
  try {
    state.balance = await higgsfield.getBalance();
    $("credits").textContent = state.balance.credits === null ? "" : `${formatCredits(state.balance.credits)} credits`;
  } catch (error) {
    if (error && error.name === "SignInRequiredError") showSignIn(error.message);
  }
}

async function enterMain() {
  showView("main");
  setMessage("message", "", false);
  $("prompt").value = settings.get("draft", "");
  renderComposer();
  renderJobs();
  refreshBalance();
  try {
    await loadModels(false);
  } catch (error) {
    handleError(error, "message");
  }
}

// ---------------------------------------------------------------------------------------------
// Reference images

function contentTypeFor(name) {
  if (/\.png$/i.test(name)) return "image/png";
  if (/\.webp$/i.test(name)) return "image/webp";
  return "image/jpeg";
}

function referenceCapacity() {
  const model = currentModel();
  if (!model || !model.referenceRole || state.kind === "video") return 0;
  const usesCanvas = state.sendCanvas && Boolean(safeDocument());
  return Math.max(0, model.maxReferences - (usesCanvas ? 1 : 0));
}

function safeDocument() {
  try {
    return ps.describeActiveDocument();
  } catch (error) {
    return null;
  }
}

function renderReferences() {
  const container = $("references");
  while (container.firstChild) container.removeChild(container.firstChild);
  const visible = state.kind !== "video" && state.references.length > 0;
  show(container, visible);
  if (!visible) return;
  const capacity = referenceCapacity();
  state.references.forEach((reference, index) => {
    const tile = document.createElement("div");
    tile.className = index < capacity ? "reference" : "reference unused";
    tile.setAttribute("title", index < capacity ? reference.name : `${reference.name} (this model will not use it)`);
    if (reference.thumbnail) {
      // The host does not scale pictures to fit by itself, so the size is set explicitly.
      const fit = fitInside(reference.size, THUMBNAIL_TILE);
      const image = document.createElement("img");
      image.setAttribute("src", reference.thumbnail);
      image.setAttribute("width", String(fit.width));
      image.setAttribute("height", String(fit.height));
      image.style.width = `${fit.width}px`;
      image.style.height = `${fit.height}px`;
      image.style.left = `${fit.left}px`;
      image.style.top = `${fit.top}px`;
      tile.appendChild(image);
    } else {
      const label = document.createElement("span");
      label.className = "hint";
      label.textContent = reference.name;
      tile.appendChild(label);
    }
    const remove = document.createElement("div");
    remove.className = "reference-remove";
    remove.setAttribute("title", "Remove");
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      state.references = state.references.filter((item) => item !== reference);
      renderReferences();
    });
    tile.appendChild(remove);
    container.appendChild(tile);
  });
}

function addReference(name, bytes, contentType, thumbnailBase64, knownSize) {
  if (bytes.length > MAX_REFERENCE_BYTES) {
    setMessage("message", `${name} is larger than 20 MB, which is too big to send.`, true);
    return;
  }
  let thumbnail = null;
  if (thumbnailBase64) thumbnail = `data:${contentType};base64,${thumbnailBase64}`;
  else if (bytes.length <= MAX_THUMBNAIL_BYTES) thumbnail = `data:${contentType};base64,${base64Encode(bytes)}`;
  state.references.push({ name, bytes, contentType, thumbnail, size: knownSize || imageSize(bytes), mediaId: null });
}

async function addReferenceFiles() {
  if ($("add-image").classList.contains("disabled")) return;
  setMessage("message", "", false);
  try {
    const files = await ps.pickImageFiles();
    for (const file of files) addReference(file.name, file.bytes, contentTypeFor(file.name), null);
    renderReferences();
  } catch (error) {
    handleError(error, "message");
  }
}

async function addReferenceLayer() {
  if ($("add-layer").classList.contains("disabled")) return;
  setMessage("message", "", false);
  try {
    const layer = await inPhotoshop(() => ps.captureActiveLayer(MAX_SEND_SIDE));
    addReference(`${layer.name}.jpg`, layer.bytes, "image/jpeg", layer.base64, { width: layer.width, height: layer.height });
    renderReferences();
  } catch (error) {
    handleError(error, "message");
  }
}

function insertForegroundColour() {
  try {
    const prompt = $("prompt");
    const hex = ps.foregroundHex();
    const text = prompt.value;
    prompt.value = text && !/\s$/.test(text) ? `${text} ${hex}` : `${text}${hex}`;
    settings.set("draft", prompt.value);
  } catch (error) {
    handleError(error, "message");
  }
}

// ---------------------------------------------------------------------------------------------
// Prompt history

function rememberPrompt(prompt) {
  const history = settings.get("history", []).filter((item) => item !== prompt);
  history.unshift(prompt);
  settings.set("history", history.slice(0, HISTORY_LIMIT));
}

function openHistory() {
  const list = $("history-list");
  while (list.firstChild) list.removeChild(list.firstChild);
  const history = settings.get("history", []);
  if (!history.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Prompts you generate with appear here.";
    list.appendChild(empty);
  }
  for (const prompt of history) {
    const item = document.createElement("div");
    item.className = "history-item";
    item.textContent = prompt;
    item.addEventListener("click", () => {
      $("prompt").value = prompt;
      settings.set("draft", prompt);
      showView("main");
    });
    list.appendChild(item);
  }
  showView("history");
}

// ---------------------------------------------------------------------------------------------
// Account and settings screen

async function openMenu() {
  setMessage("menu-message", "", false);
  $("use-unlimited").checked = state.useUnlimited;
  $("about").textContent = `Higgsfield for Photoshop ${manifest.version}. A free, open-source community plugin; not made by or affiliated with Higgsfield or Adobe.`;
  const balance = state.balance;
  $("account-line").textContent = balance
    ? `Plan: ${balance.plan ? pretty(balance.plan) : "unknown"}${balance.credits === null ? "" : ` · ${formatCredits(balance.credits)} credits`}`
    : "";
  show($("workspace-field"), false);
  show($("reload-panel-row"), Boolean(window.hfDebug));
  showView("menu");
  try {
    const workspaces = await higgsfield.listWorkspaces();
    if (workspaces.length > 1) {
      const selected = workspaces.find((workspace) => workspace.isSelected) || workspaces[0];
      fillPicker(
        $("workspace"),
        workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })),
        selected.id,
        async (id) => {
          try {
            await higgsfield.selectWorkspace(workspaces.find((workspace) => workspace.id === id));
            setMessage("menu-message", "Workspace changed.", false);
            refreshBalance();
          } catch (error) {
            handleError(error, "menu-message");
          }
        }
      );
      show($("workspace-field"), true);
    }
  } catch (error) {
    handleError(error, "menu-message");
  }
}

async function reloadModels() {
  setMessage("menu-message", "Loading models…", false);
  try {
    await loadModels(true);
    setMessage("menu-message", `${state.models.image.length} image and ${state.models.video.length} video models loaded.`, false);
  } catch (error) {
    handleError(error, "menu-message");
  }
}

async function openLink(url, reason) {
  try {
    await openInBrowser(url, reason);
  } catch (error) {
    // The user declined the prompt to open a browser; nothing to do.
  }
}

// ---------------------------------------------------------------------------------------------
// Jobs

const ACTIVE_PHASES = new Set(["capturing", "uploading", "generating", "downloading", "placing"]);

function jobStatusText(job) {
  switch (job.phase) {
    case "capturing":
      return "Reading the canvas…";
    case "uploading":
      return "Uploading…";
    case "generating":
      return `${job.kind === "video" ? "Making the video" : "Generating"}… ${elapsed(job.startedAt)}`;
    case "downloading":
      return "Downloading…";
    case "placing":
      return "Placing…";
    case "ready":
      return job.note || "Ready to place";
    case "done":
      return job.kind === "video" ? "Video ready" : job.note || "Placed";
    case "failed":
      return job.error || "Failed";
    default:
      return "";
  }
}

function jobButton(label, onClick) {
  const button = document.createElement("sp-action-button");
  button.setAttribute("size", "s");
  button.setAttribute("quiet", "");
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function removeJob(job) {
  state.jobs = state.jobs.filter((item) => item !== job);
  renderJobs();
}

function renderJobs() {
  const container = $("jobs");
  while (container.firstChild) container.removeChild(container.firstChild);
  for (const job of state.jobs) {
    const row = document.createElement("div");
    row.className = "job";

    const text = document.createElement("div");
    text.className = "job-text";
    const status = document.createElement("div");
    status.className = job.phase === "failed" ? "job-status error" : "job-status";
    status.textContent = jobStatusText(job);
    job.statusElement = status;
    const prompt = document.createElement("div");
    prompt.className = "job-prompt";
    prompt.textContent = `${job.modelName} · ${job.prompt}`;
    text.appendChild(status);
    text.appendChild(prompt);
    row.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "job-actions";
    if (ACTIVE_PHASES.has(job.phase)) {
      if (job.phase !== "placing") {
        const cancel = jobButton("Cancel", () => {
          job.controller.abort();
          removeJob(job);
        });
        cancel.setAttribute(
          "title",
          job.phase === "generating"
            ? "Stops waiting. Higgsfield may still finish the job and use the credits; it will be in your library."
            : "Stop"
        );
        actions.appendChild(cancel);
      }
    } else {
      if (job.phase === "ready") actions.appendChild(jobButton("Place", () => placeJob(job)));
      if (job.phase === "done" && job.kind === "video") {
        actions.appendChild(jobButton("Save…", () => saveVideo(job)));
        actions.appendChild(jobButton("Open", () => openLink(job.videoUrl, "Opening the video in your browser.")));
      }
      actions.appendChild(jobButton("Dismiss", () => removeJob(job)));
    }
    row.appendChild(actions);
    container.appendChild(row);
  }
}

function setPhase(job, phase, details) {
  log("job", job.id, job.kind, phase, (details && (details.error || details.note)) || "");
  job.phase = phase;
  if (details) Object.assign(job, details);
  renderJobs();
}

setInterval(() => {
  for (const job of state.jobs) {
    if (job.phase === "generating" && job.statusElement) job.statusElement.textContent = jobStatusText(job);
  }
}, 1000);

setInterval(() => {
  if (!$("view-main").classList.contains("hidden")) updateTarget();
}, 2000);

function layerNameFor(prompt) {
  const clean = prompt.replace(/\s+/g, " ").trim();
  return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
}

async function placeJob(job) {
  setPhase(job, "placing");
  try {
    if (job.documentId === null) {
      await inPhotoshop(() => ps.openAsDocuments(job.images));
    } else {
      await inPhotoshop(() =>
        ps.placeResults({
          documentId: job.documentId,
          images: job.images,
          box: job.box,
          mask: job.mask,
          feather: job.feather,
          name: layerNameFor(job.prompt),
        })
      );
    }
    job.images = null;
    job.mask = null;
    setPhase(job, "done", { note: job.skipped ? `Placed. ${job.skipped}` : "Placed" });
    if (!job.skipped) setTimeout(() => removeJob(job), 5000);
  } catch (error) {
    log("place", job.id, "error", String((error && error.stack) || error));
    if (/no longer open/i.test(String(error && error.message))) {
      setPhase(job, "failed", { error: error.message, images: null, mask: null });
    } else {
      setPhase(job, "ready", { note: `${readable(error)} Press Place when ready.` });
    }
  }
}

async function saveVideo(job) {
  try {
    const response = await fetch(job.videoUrl);
    if (!response.ok) throw new Error(`Downloading the video failed (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await ps.saveFileAs(job.fileName || "higgsfield-video.mp4", bytes);
  } catch (error) {
    setPhase(job, "done", { note: readable(error) });
  }
}

function settingsFor(model) {
  const out = { ...model.fixed };
  for (const param of model.params) {
    const value = chosenParam(model, param);
    if (value === "") continue;
    out[param.name] = param.numeric ? Number(value) : value;
  }
  return out;
}

async function uploadReference(reference, signal) {
  if (!reference.mediaId) {
    reference.mediaId = await higgsfield.uploadImage(reference.bytes, {
      filename: reference.name,
      contentType: reference.contentType,
      signal,
    });
  }
  return reference.mediaId;
}

async function runJob(job, context) {
  const { model, doc, plan, useCanvas, references } = context;
  const signal = job.controller.signal;
  const stopped = () => signal.aborted;

  try {
    const medias = [];

    // 1. Read the canvas (and the selection) before the user changes anything.
    if (doc && (useCanvas || doc.selection)) {
      const size = captureSize(plan.box, MAX_SEND_SIDE);
      const captured = await inPhotoshop(() =>
        ps.captureForGeneration({
          documentId: doc.id,
          box: plan.box,
          size,
          withSelection: Boolean(doc.selection),
        })
      );
      if (stopped()) return;
      job.mask = captured.mask;
      if (useCanvas && captured.image) {
        setPhase(job, "uploading");
        const mediaId = await higgsfield.uploadImage(captured.image.bytes, {
          filename: "canvas.jpg",
          contentType: "image/jpeg",
          signal,
        });
        medias.push({ role: model.referenceRole, value: mediaId });
      } else if (job.kind === "video") {
        throw new Error("That part of the document is empty, so there is no picture to animate.");
      }
    }

    // 2. Reference images.
    if (references.length) {
      setPhase(job, "uploading");
      for (const reference of references) {
        medias.push({ role: model.referenceRole, value: await uploadReference(reference, signal) });
      }
    }
    if (stopped()) return;

    // 3. Ask Higgsfield.
    const params = {
      model: model.id,
      prompt: job.prompt,
      use_unlim: Boolean(state.useUnlimited && model.supportsUnlimited),
      ...settingsFor(model),
    };
    if (job.ratioLabel) params.aspect_ratio = job.ratioLabel;
    if (job.kind === "image") params.count = state.useUnlimited && model.supportsUnlimited ? 1 : job.count;
    if (medias.length) params.medias = medias;

    setPhase(job, "generating", { startedAt: Date.now() });
    const { jobIds } = await higgsfield.submit(job.kind, params, signal);
    const finished = await higgsfield.waitForJobs(jobIds, {
      signal,
      timeoutMs: job.kind === "video" ? 45 * 60 * 1000 : 15 * 60 * 1000,
    });
    if (stopped()) return;
    refreshBalance();
    rememberPrompt(job.prompt);

    const succeeded = finished.filter((item) => item.ok);
    const failed = finished.filter((item) => !item.ok);
    if (!succeeded.length) {
      const first = failed[0] || {};
      const reasons = { nsfw: "Higgsfield blocked this as unsafe content.", ip_detected: "Higgsfield blocked this for copyright reasons." };
      throw new Error(first.error || reasons[first.status] || "Higgsfield could not make this. Try a different prompt or model.");
    }

    // 4. Bring the result home.
    if (job.kind === "video") {
      setPhase(job, "done", { videoUrl: succeeded[0].url, fileName: succeeded[0].fileName });
      return;
    }

    setPhase(job, "downloading");
    const images = [];
    let unplaceable = 0;
    for (const result of succeeded) {
      const match = PLACEABLE.exec(result.fileName || "") || PLACEABLE.exec(result.url);
      if (!match) {
        unplaceable++;
        continue;
      }
      const response = await fetch(result.url);
      if (!response.ok) throw new Error(`Downloading the result failed (HTTP ${response.status}).`);
      images.push({ bytes: new Uint8Array(await response.arrayBuffer()), extension: match[1].toLowerCase() });
      if (stopped()) return;
    }
    if (!images.length) {
      throw new Error("The result is in a format Photoshop cannot place. Find it in your Higgsfield library.");
    }
    job.images = images;
    const notes = [];
    if (failed.length) notes.push(`${failed.length} of ${finished.length} failed.`);
    if (unplaceable) notes.push(`${unplaceable} could not be placed.`);
    job.skipped = notes.join(" ");

    const active = safeDocument();
    if (job.documentId === null || (active && active.id === job.documentId)) {
      await placeJob(job);
    } else {
      setPhase(job, "ready", { note: "Ready. Switch back to its document and press Place." });
    }
  } catch (error) {
    if (error instanceof CancelledError || stopped()) return;
    log("job", job.id, "error", String((error && error.stack) || error));
    if (error && error.name === "SignInRequiredError") {
      removeJob(job);
      showSignIn(error.message);
      return;
    }
    setPhase(job, "failed", { error: readable(error), images: null, mask: null });
  }
}

function generate() {
  if ($("view-main").classList.contains("hidden")) return;
  setMessage("message", "", false);
  const prompt = $("prompt").value.trim();
  const model = currentModel();
  if (!model) {
    setMessage("message", "Models are still loading. Try again in a moment.", true);
    return;
  }
  if (!prompt) {
    setMessage("message", "Type what you want first.", true);
    return;
  }

  const doc = safeDocument();
  const isVideo = state.kind === "video";
  if (isVideo && !doc) {
    setMessage("message", "Open an image first. The video starts from what is on the canvas.", true);
    return;
  }

  const forced = chosenRatio(model);
  let plan = null;
  let ratioLabel = null;
  if (doc) {
    plan = planCapture({
      document: doc,
      selection: doc.selection,
      ratios: model.ratios,
      forcedRatio: forced === "auto" ? null : forced,
    });
    ratioLabel = plan.ratioLabel;
  } else if (forced !== "auto") {
    ratioLabel = forced;
  } else {
    const ratios = concreteRatios(model);
    ratioLabel = ratios.includes("1:1") ? "1:1" : ratios[0] || null;
  }

  const useCanvas = Boolean(doc) && Boolean(model.referenceRole) && (isVideo || state.sendCanvas);
  const references = isVideo ? [] : state.references.slice(0, referenceCapacity());

  const job = {
    id: nextLocalId++,
    kind: state.kind,
    prompt,
    modelName: model.name,
    count: state.count,
    ratioLabel,
    phase: "capturing",
    startedAt: Date.now(),
    controller: newController(),
    documentId: doc ? doc.id : null,
    box: plan ? plan.box : null,
    feather: doc && doc.selection ? featherFor(doc.selection) : 0,
    mask: null,
    images: null,
    skipped: "",
  };
  log("generate", job.kind, model.id, "ratio", ratioLabel, "box", plan ? JSON.stringify(plan.box) : "none", "canvas", useCanvas, "refs", references.length);
  state.jobs.unshift(job);
  renderJobs();
  runJob(job, { model, doc, plan, useCanvas, references });
}

// ---------------------------------------------------------------------------------------------
// Wiring

function wire() {
  $("connect").addEventListener("click", startSignIn);
  $("signin-submit").addEventListener("click", finishSignIn);
  $("signin-cancel").addEventListener("click", cancelSignIn);
  $("signin-reopen").addEventListener("click", async () => {
    if (!state.signInUrl) {
      await startSignIn();
      return;
    }
    openLink(state.signInUrl, "Opening Higgsfield in your browser so you can sign in.");
  });

  $("tab-image").addEventListener("click", () => switchKind("image"));
  $("tab-video").addEventListener("click", () => switchKind("video"));
  $("open-menu").addEventListener("click", openMenu);
  $("menu-back").addEventListener("click", () => showView("main"));
  $("open-history").addEventListener("click", openHistory);
  $("history-back").addEventListener("click", () => showView("main"));
  $("history-clear").addEventListener("click", () => {
    settings.set("history", []);
    openHistory();
  });

  $("add-image").addEventListener("click", addReferenceFiles);
  $("add-layer").addEventListener("click", addReferenceLayer);
  $("add-colour").addEventListener("click", insertForegroundColour);

  $("prompt").addEventListener("input", () => settings.set("draft", $("prompt").value));
  $("prompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      generate();
    }
  });
  $("generate").addEventListener("click", generate);

  $("send-canvas").addEventListener("change", (event) => {
    state.sendCanvas = Boolean(event.target.checked);
    settings.set("sendCanvas", state.sendCanvas);
    renderReferences();
  });
  $("use-unlimited").addEventListener("change", (event) => {
    state.useUnlimited = Boolean(event.target.checked);
    settings.set("useUnlimited", state.useUnlimited);
    scheduleEstimate();
  });
  $("reload-models").addEventListener("click", reloadModels);
  $("open-library").addEventListener("click", () => openLink(LIBRARY_URL, "Opening Higgsfield in your browser."));
  $("open-project").addEventListener("click", () => openLink(PROJECT_URL, "Opening the plugin's page in your browser."));
  $("sign-out").addEventListener("click", signOut);
  $("reload-panel").addEventListener("click", () => window.location.reload());
}

function switchKind(kind) {
  if (state.kind === kind) return;
  state.kind = kind;
  settings.set("kind", kind);
  setMessage("message", "", false);
  renderComposer();
}

async function start() {
  wire();
  log("start", manifest.version, "host", require("uxp").host.version);
  try {
    const signedIn = await auth.isSignedIn();
    log("signed in", signedIn);
    if (signedIn) await enterMain();
    else await showSignIn("");
  } catch (error) {
    await showSignIn(readable(error));
  }
}

entrypoints.setup({
  panels: {
    main: {
      show() {
        updateTarget();
      },
    },
  },
  commands: {
    submitPrompt: () => generate(),
  },
});

start();
