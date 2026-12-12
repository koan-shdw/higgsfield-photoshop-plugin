// What the plugin asks of Higgsfield, expressed as plain functions over the MCP tools.
// Nothing here knows about Photoshop, so the same code runs in Node for testing.

const { ToolError, fetchSignal } = require("./mcp.js");

class CancelledError extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "CancelledError";
  }
}

// Settings worth showing in a compact panel. Everything else keeps the model's default.
const SHOWN_PARAMS = {
  image: ["resolution", "quality", "variant", "mode", "thinking_level", "background", "model_type"],
  // A video model's "mode" is chosen for the user: the panel always animates the picture it sends.
  video: ["resolution", "quality", "variant"],
};
const COMMON_DURATIONS = [3, 4, 5, 6, 8, 10, 12, 15, 20, 30];

const PARAM_LABELS = {
  resolution: "Resolution",
  quality: "Quality",
  variant: "Variant",
  mode: "Mode",
  thinking_level: "Thinking",
  background: "Background",
  model_type: "Type",
  duration: "Seconds",
};

// Catalogue entries that are a duplicate, or only make sense inside one of Higgsfield's own studios.
const HIDDEN_MODELS = new Set([
  "auto",
  "image_auto",
  "soul_v2",
  "soul_cast",
  "soul_location",
  "3d_jutsu_angles",
  "recraft_v4_styles",
  "ms_image",
  "ad_multiplier",
]);

const FAMILY_ORDER = ["nano_banana", "gpt_image", "seedream", "seedance", "kling", "veo", "flux", "ideogram", "grok", "wan", "soul"];

const TERMINAL_OK = new Set(["completed"]);
const TERMINAL_FAILED = new Set(["failed", "nsfw", "ip_detected", "canceled", "cancelled", "error"]);

function familyRank(id) {
  const index = FAMILY_ORDER.findIndex((family) => id.startsWith(family));
  return index === -1 ? FAMILY_ORDER.length : index;
}

function maxFromDescription(description) {
  const match = /(?:max|at most|up to)\s+(\d+|one|two|three|four|five|six|eight|ten|fourteen|sixteen)/i.exec(description || "");
  if (!match) return null;
  const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, eight: 8, ten: 10, fourteen: 14, sixteen: 16 };
  return Number(match[1]) || words[match[1].toLowerCase()] || null;
}

/** Reduces one catalogue entry to what the panel needs. Returns null for entries it cannot drive. */
function normaliseModel(entry) {
  if (!entry || !entry.id || HIDDEN_MODELS.has(entry.id)) return null;
  const parameters = Array.isArray(entry.parameters) ? entry.parameters : [];
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  const ratios = Array.isArray(entry.aspect_ratios) ? entry.aspect_ratios : [];
  const description = entry.description || "";

  if (!entry.provider_name && !description) return null; // internal building blocks
  if (ratios.length === 0) return null; // upscalers, background removal and other utilities
  if (parameters.some((param) => param.required === "required")) return null;
  if (tags.includes("marketing")) return null;
  if (/made only in/i.test(description)) return null;

  const type = entry.output_type === "video" ? "video" : "image";
  const media = (Array.isArray(entry.medias) ? entry.medias : []).find((item) => item.type === "image");
  const roles = media && Array.isArray(media.roles) ? media.roles : [];
  let referenceRole = null;
  let maxReferences = 0;
  if (type === "video") {
    // The panel makes video from the picture in Photoshop, so the model must take a first frame.
    if (!roles.includes("start_image")) return null;
    referenceRole = "start_image";
    maxReferences = 1;
  } else {
    if (roles.includes("image_references")) referenceRole = "image_references";
    else if (roles.includes("image")) referenceRole = "image";
    else if (roles.length) referenceRole = roles[0];
    if (referenceRole) {
      maxReferences = (media && Number(media.max)) || maxFromDescription(media && media.description) || 4;
    }
  }

  const params = parameters
    .filter((param) => SHOWN_PARAMS[type].includes(param.name) && Array.isArray(param.options) && param.options.length > 1)
    .map((param) => ({
      name: param.name,
      label: PARAM_LABELS[param.name] || param.name,
      options: param.options.map(String),
      default: param.default === undefined || param.default === null ? null : String(param.default),
      numeric: false,
    }));

  // Settings the panel fills in by itself.
  const fixed = {};
  if (type === "video") {
    const mode = parameters.find((param) => param.name === "mode" && Array.isArray(param.options));
    if (mode) {
      if (mode.options.includes("image-to-video")) fixed.mode = "image-to-video";
      else if (mode.options.includes("omni_reference")) fixed.mode = "omni_reference";
    }
    const duration = parameters.find((param) => param.name === "duration");
    if (duration) {
      let seconds;
      if (Array.isArray(duration.options) && duration.options.length) {
        seconds = duration.options.map(Number);
      } else {
        const min = Math.max(1, Number(duration.min) || 1);
        const max = Number(duration.max) || 10;
        seconds = COMMON_DURATIONS.filter((value) => value >= min && value <= max);
      }
      const fallback = Number(duration.default) > 0 ? Number(duration.default) : seconds[0];
      if (fallback && !seconds.includes(fallback)) seconds = [...seconds, fallback].sort((a, b) => a - b);
      if (seconds.length > 1) {
        params.push({
          name: "duration",
          label: PARAM_LABELS.duration,
          options: seconds.map(String),
          default: fallback ? String(fallback) : null,
          numeric: true,
        });
      }
    }
  }

  return {
    id: entry.id,
    name: entry.name || entry.id,
    provider: entry.provider_name || "",
    description,
    type,
    ratios,
    params,
    fixed,
    referenceRole,
    maxReferences,
    supportsUnlimited: Boolean(entry.supports_unlim),
  };
}

function sortModels(models) {
  return models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => familyRank(a.model.id) - familyRank(b.model.id) || a.index - b.index)
    .map((item) => item.model);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new CancelledError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new CancelledError());
        },
        { once: true }
      );
    }
  });
}

/**
 * @param {object} deps
 * @param {{callTool(name:string,args:object,options?:object):Promise<{data:any,text:string}>}} deps.mcp
 * @param {typeof fetch} deps.fetch
 */
function createHiggsfield(deps) {
  const { mcp, fetch } = deps;

  async function call(name, args, signal) {
    if (signal && signal.aborted) throw new CancelledError();
    try {
      return await mcp.callTool(name, args, signal ? { signal } : undefined);
    } catch (error) {
      if (signal && signal.aborted) throw new CancelledError();
      throw error;
    }
  }

  /** Every model of this type the panel can drive, most useful first. */
  async function listModels(type) {
    const entries = [];
    let after;
    for (let page = 0; page < 10; page++) {
      const { data } = await call("models_explore", { action: "list", type, limit: 100, ...(after ? { after } : {}) });
      if (!data || !Array.isArray(data.items)) break;
      entries.push(...data.items);
      if (!data.has_more || !data.next_page_token) break;
      after = data.next_page_token;
    }
    const seen = new Set();
    const models = [];
    for (const entry of entries) {
      const model = normaliseModel(entry);
      if (!model || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
    return sortModels(models);
  }

  async function getBalance() {
    const { data } = await call("balance", {});
    return {
      credits: data && typeof data.credits === "number" ? data.credits : null,
      plan: (data && data.subscription_plan_type) || null,
    };
  }

  async function listWorkspaces() {
    const { data } = await call("list_workspaces", {});
    const workspaces = (data && Array.isArray(data.workspaces) ? data.workspaces : []).map((workspace) => ({
      id: workspace.id,
      name: workspace.name || (workspace.type === "private" ? "Personal" : "Workspace"),
      isPrivate: workspace.type === "private",
      isSelected: Boolean(workspace.is_selected),
      credits: typeof workspace.credits === "number" ? workspace.credits : null,
    }));
    // With nothing selected, Higgsfield works in the private workspace.
    if (workspaces.length && !workspaces.some((workspace) => workspace.isSelected)) {
      const personal = workspaces.find((workspace) => workspace.isPrivate) || workspaces[0];
      personal.isSelected = true;
    }
    return workspaces;
  }

  /** Switches workspace. Higgsfield remembers this for every app connected to the account. */
  async function selectWorkspace(workspace) {
    await call("select_workspace", workspace.isPrivate ? { clear: true } : { workspace_id: workspace.id });
  }

  /**
   * Uploads image bytes and returns the media id to reference in a generation.
   * @param {Uint8Array|ArrayBuffer} bytes
   * @param {{filename:string, contentType:string, signal?:AbortSignal}} options
   */
  async function uploadImage(bytes, options) {
    const { filename, contentType, signal } = options;
    const { data } = await call("media_upload", { filename, content_type: contentType }, signal);
    const slot = data && Array.isArray(data.uploads) ? data.uploads[0] : data;
    if (!slot || !slot.upload_url || !slot.media_id) {
      throw new Error("Higgsfield did not give the plugin a place to upload the image.");
    }
    const body = bytes instanceof Uint8Array ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes;
    const response = await fetch(slot.upload_url, {
      method: slot.method || "PUT",
      headers: { "Content-Type": slot.content_type || contentType },
      body,
      ...fetchSignal(signal),
    });
    if (!response.ok) {
      throw new Error(`Uploading the image to Higgsfield failed (HTTP ${response.status}).`);
    }
    await call("media_confirm", { type: "image", media_id: slot.media_id }, signal);
    return slot.media_id;
  }

  /** Credits a request would cost, or null when Higgsfield cannot say. */
  async function estimate(kind, params, signal) {
    try {
      const { data } = await call(kind === "video" ? "estimate_video_cost" : "estimate_image_cost", { params }, signal);
      const credits = data && data.cost && typeof data.cost.credits === "number" ? data.cost.credits : null;
      return credits;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      return null;
    }
  }

  /**
   * Starts a generation. Returns the job ids, one per requested variant.
   * @param {"image"|"video"} kind
   * @param {object} params  model, prompt, aspect_ratio, count, medias and model settings
   */
  async function submit(kind, params, signal) {
    const { data, text } = await call(kind === "video" ? "generate_video" : "generate_image", { params }, signal);
    const results = data && Array.isArray(data.results) ? data.results : [];
    const jobIds = results.map((result) => result && result.id).filter(Boolean);
    if (!jobIds.length) {
      if (data && data.unlim_choice) {
        throw new ToolError("Higgsfield asked whether to use your unlimited allowance. Set that choice in the panel menu and try again.");
      }
      const reason = (data && (data.error || data.message)) || text || "Higgsfield did not start the generation.";
      throw new ToolError(typeof reason === "string" ? reason.slice(0, 400) : "Higgsfield did not start the generation.");
    }
    return { jobIds, adjustments: (data && data.adjustments) || null };
  }

  /**
   * Waits until every job has finished. Calls onUpdate with the latest status of each job.
   * @returns {Promise<Array<{jobId:string,status:string,ok:boolean,url:string|null,fileName:string|null,error:string|null}>>}
   */
  async function waitForJobs(jobIds, options) {
    const { signal, onUpdate } = options || {};
    const deadline = Date.now() + ((options && options.timeoutMs) || 15 * 60 * 1000);
    const jobs = jobIds.map((jobId, index) => ({ index, job_id: jobId }));
    let failures = 0;

    for (;;) {
      if (signal && signal.aborted) throw new CancelledError();
      let data;
      try {
        ({ data } = await call("jobs_wait", { jobs, timeout_seconds: 15 }, signal));
        failures = 0;
      } catch (error) {
        if (error instanceof CancelledError || error.name === "SignInRequiredError" || error instanceof ToolError) throw error;
        // A dropped connection does not end the job; keep waiting unless it keeps happening.
        if (++failures >= 5) throw error;
        await sleep(3000, signal);
        continue;
      }

      const reported = data && Array.isArray(data.jobs) ? data.jobs : [];
      const states = jobIds.map((jobId, index) => {
        const job = reported.find((item) => item.job_id === jobId || item.index === index) || {};
        const status = String(job.status || "pending").toLowerCase();
        return {
          jobId,
          status,
          ok: TERMINAL_OK.has(status) && Boolean(job.result_url),
          done: TERMINAL_OK.has(status) || TERMINAL_FAILED.has(status),
          url: job.result_url || null,
          fileName: job.file_name || null,
          error: job.error || null,
        };
      });
      if (onUpdate) onUpdate(states);
      if ((data && data.all_terminal) || states.every((state) => state.done)) return states;
      if (Date.now() > deadline) throw new Error("Higgsfield is taking too long. The job may still finish; check your Higgsfield library.");
      await sleep(Math.max(1, Number(data && data.poll_after_seconds) || 2) * 1000, signal);
    }
  }

  return { listModels, getBalance, listWorkspaces, selectWorkspace, uploadImage, estimate, submit, waitForJobs };
}

module.exports = { createHiggsfield, normaliseModel, sortModels, CancelledError, SHOWN_PARAMS };
