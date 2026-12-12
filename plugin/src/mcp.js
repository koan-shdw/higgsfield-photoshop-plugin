// A small Model Context Protocol client (Streamable HTTP transport, request/response only).
// It is all the plugin needs to call Higgsfield's tools: initialize once, then tools/call.

const { SignInRequiredError } = require("./oauth.js");

const PROTOCOL_VERSION = "2025-06-18";

/** Only a real AbortSignal may be handed to fetch; older runtimes get a plain flag instead. */
function fetchSignal(signal) {
  return typeof AbortSignal !== "undefined" && signal instanceof AbortSignal ? { signal } : {};
}

class ToolError extends Error {
  constructor(message, tool) {
    super(message);
    this.name = "ToolError";
    this.tool = tool;
  }
}

/** Pulls the JSON-RPC reply with the given id out of a text/event-stream body. */
function parseEventStream(text, id) {
  let fallback = null;
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    let message;
    try {
      message = JSON.parse(data);
    } catch (error) {
      continue;
    }
    if (message && message.id === id && ("result" in message || "error" in message)) return message;
    if (message && ("result" in message || "error" in message)) fallback = message;
  }
  return fallback;
}

/**
 * Turns a tools/call result into something convenient:
 * `data` is the structured payload when there is one, `text` is the plain text.
 */
function readToolResult(result) {
  const parts = Array.isArray(result && result.content) ? result.content : [];
  const text = parts
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  let data = null;
  if (result && result.structuredContent && typeof result.structuredContent === "object") {
    data = result.structuredContent;
  } else if (text) {
    try {
      data = JSON.parse(text);
    } catch (error) {
      data = null;
    }
  }
  return { data, text, isError: Boolean(result && result.isError), raw: result };
}

/**
 * @param {object} deps
 * @param {typeof fetch} deps.fetch
 * @param {string} deps.url
 * @param {{getAccessToken():Promise<string>, refresh():Promise<string>}} deps.auth
 * @param {{name:string, version:string}} deps.clientInfo
 */
function createMcpClient(deps) {
  const { fetch, url, auth, clientInfo } = deps;
  let nextId = 1;
  let sessionId = null;
  let negotiatedVersion = null;
  let starting = null;

  async function post(message, token, signal) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    if (negotiatedVersion) headers["MCP-Protocol-Version"] = negotiatedVersion;
    return fetch(url, { method: "POST", headers, body: JSON.stringify(message), ...fetchSignal(signal) });
  }

  async function send(message, signal) {
    let token = await auth.getAccessToken();
    let response = await post(message, token, signal);
    if (response.status === 401) {
      token = await auth.refresh();
      response = await post(message, token, signal);
      if (response.status === 401) throw new SignInRequiredError("Higgsfield no longer accepts this sign-in. Connect again.");
    }
    return response;
  }

  async function rpc(method, params, signal) {
    const id = nextId++;
    const response = await send({ jsonrpc: "2.0", id, method, params }, signal);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const error = new Error(`Higgsfield answered HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
      error.status = response.status;
      throw error;
    }
    const newSession = response.headers.get("mcp-session-id");
    if (newSession) sessionId = newSession;

    const type = (response.headers.get("content-type") || "").toLowerCase();
    const text = await response.text();
    let message;
    if (type.includes("text/event-stream")) {
      message = parseEventStream(text, id);
    } else {
      try {
        message = JSON.parse(text);
      } catch (error) {
        message = parseEventStream(text, id);
      }
    }
    if (!message) throw new Error("Higgsfield sent a reply the plugin could not read.");
    if (message.error) {
      const error = new Error(message.error.message || "Higgsfield reported an error.");
      error.code = message.error.code;
      throw error;
    }
    return message.result;
  }

  async function start() {
    if (starting) return starting;
    starting = (async () => {
      sessionId = null;
      negotiatedVersion = null;
      const result = await rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo,
      });
      negotiatedVersion = (result && result.protocolVersion) || PROTOCOL_VERSION;
      const response = await send({ jsonrpc: "2.0", method: "notifications/initialized" });
      // A notification has no reply body worth reading; drain it so the connection is reusable.
      await response.text().catch(() => "");
    })();
    try {
      await starting;
    } catch (error) {
      starting = null;
      throw error;
    }
  }

  /** Forget the session, e.g. after signing out. */
  function reset() {
    starting = null;
    sessionId = null;
    negotiatedVersion = null;
  }

  /**
   * Calls a tool and returns `{ data, text }`. Throws ToolError when the tool reports a failure.
   */
  async function callTool(name, args, options) {
    const signal = options && options.signal;
    await start();
    let result;
    try {
      result = await rpc("tools/call", { name, arguments: args || {} }, signal);
    } catch (error) {
      // The server forgets sessions after a while; start a new one and try once more.
      if (error.status === 404 || error.status === 400) {
        reset();
        await start();
        result = await rpc("tools/call", { name, arguments: args || {} }, signal);
      } else {
        throw error;
      }
    }
    const parsed = readToolResult(result);
    if (parsed.isError) {
      throw new ToolError(parsed.text || `Higgsfield could not run ${name}.`, name);
    }
    return parsed;
  }

  async function listTools() {
    await start();
    const result = await rpc("tools/list", {});
    return (result && result.tools) || [];
  }

  return { callTool, listTools, reset };
}

module.exports = { createMcpClient, readToolResult, parseEventStream, fetchSignal, ToolError, PROTOCOL_VERSION };
