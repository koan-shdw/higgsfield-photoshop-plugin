const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { sha256, base64UrlEncode, base64Encode, base64Decode } = require("../plugin/src/sha256.js");
const { createAuth, SignInRequiredError, CLIENT_ID } = require("../plugin/src/oauth.js");
const { createMcpClient, parseEventStream, readToolResult, ToolError } = require("../plugin/src/mcp.js");
const { normaliseModel, createHiggsfield } = require("../plugin/src/higgsfield.js");

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: async (key) => (map.has(key) ? map.get(key) : null),
    setItem: async (key, value) => void map.set(key, value),
    removeItem: async (key) => void map.delete(key),
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => ({ "content-type": "application/json", ...headers })[name.toLowerCase()] || null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("sha256 and base64 match the reference implementations", () => {
  for (const text of ["", "abc", "x".repeat(55), "x".repeat(56), "x".repeat(200), "é漢😀"]) {
    assert.equal(Buffer.from(sha256(text)).toString("hex"), crypto.createHash("sha256").update(text).digest("hex"));
  }
  for (let length = 0; length < 40; length++) {
    const bytes = crypto.randomBytes(length);
    assert.equal(base64Encode(bytes), bytes.toString("base64"));
    assert.equal(base64UrlEncode(bytes), bytes.toString("base64url"));
    assert.deepEqual(Buffer.from(base64Decode(bytes.toString("base64"))), bytes);
  }
});

function authWith(fetch, storage = memoryStorage()) {
  return { storage, auth: createAuth({ fetch, storage, randomBytes: (n) => new Uint8Array(crypto.randomBytes(n)) }) };
}

test("sign-in sends a PKCE challenge and exchanges the pasted code with its verifier", async () => {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes(".well-known")) throw new Error("offline"); // falls back to built-in endpoints
    return jsonResponse({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
  };
  const { auth } = authWith(fetch);
  const { url, state } = await auth.beginSignIn();
  const query = new URL(url).searchParams;
  assert.equal(query.get("client_id"), CLIENT_ID);
  assert.equal(query.get("code_challenge_method"), "S256");
  assert.equal(query.get("resource"), "https://mcp.higgsfield.ai/mcp");
  assert.equal(await auth.hasPendingSignIn(), true);

  await auth.finishSignIn(`the-code~${state}`);
  const body = new URLSearchParams(calls.at(-1).options.body);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), "the-code");
  // The verifier sent now must hash to the challenge sent earlier.
  assert.equal(base64UrlEncode(sha256(body.get("code_verifier"))), query.get("code_challenge"));
  assert.equal(await auth.getAccessToken(), "access-1");
  assert.equal(await auth.hasPendingSignIn(), false);
});

test("a code from a different sign-in is refused before anything is sent", async () => {
  let tokenCalls = 0;
  const fetch = async (url) => {
    if (url.includes(".well-known")) throw new Error("offline");
    tokenCalls++;
    return jsonResponse({ access_token: "x" });
  };
  const { auth } = authWith(fetch);
  await auth.beginSignIn();
  await assert.rejects(auth.finishSignIn("code~another-state"), /different sign-in/);
  assert.equal(tokenCalls, 0);
});

test("an expired token is refreshed once, even when several callers ask together", async () => {
  let refreshes = 0;
  const fetch = async (url, options = {}) => {
    if (url.includes(".well-known")) throw new Error("offline");
    assert.equal(new URLSearchParams(options.body).get("grant_type"), "refresh_token");
    refreshes++;
    return jsonResponse({ access_token: "fresh", expires_in: 3600 });
  };
  const storage = memoryStorage();
  storage.map.set("hfps.tokens", JSON.stringify({ access_token: "old", refresh_token: "r", expires_at: Date.now() - 1 }));
  const { auth } = authWith(fetch, storage);
  assert.deepEqual(await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()]), ["fresh", "fresh", "fresh"]);
  assert.equal(refreshes, 1);
  // The refresh token survives a response that does not repeat it.
  assert.equal(JSON.parse(storage.map.get("hfps.tokens")).refresh_token, "r");
});

test("a rejected refresh clears the sign-in and asks the user to connect again", async () => {
  const fetch = async (url) => {
    if (url.includes(".well-known")) throw new Error("offline");
    return jsonResponse({ error: "invalid_grant" }, 400);
  };
  const storage = memoryStorage();
  storage.map.set("hfps.tokens", JSON.stringify({ access_token: "old", refresh_token: "r", expires_at: 0 }));
  const { auth } = authWith(fetch, storage);
  await assert.rejects(auth.getAccessToken(), SignInRequiredError);
  assert.equal(await auth.isSignedIn(), false);
});

test("parseEventStream finds the reply with the right id", () => {
  const stream = [
    "event: message",
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
    "",
    "event: message",
    'data: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}',
    "",
    "",
  ].join("\r\n");
  assert.deepEqual(parseEventStream(stream, 7).result, { ok: true });
  assert.equal(parseEventStream("data: not json\n\n", 1), null);
});

test("readToolResult prefers structured content and falls back to JSON text", () => {
  assert.deepEqual(readToolResult({ structuredContent: { a: 1 }, content: [{ type: "text", text: "ignored" }] }).data, { a: 1 });
  assert.deepEqual(readToolResult({ content: [{ type: "text", text: '{"b":2}' }] }).data, { b: 2 });
  const plain = readToolResult({ content: [{ type: "text", text: "just words" }], isError: true });
  assert.equal(plain.data, null);
  assert.equal(plain.text, "just words");
  assert.equal(plain.isError, true);
});

function fakeServer(handlers) {
  const seen = [];
  const fetch = async (url, options) => {
    const message = JSON.parse(options.body);
    seen.push({ message, headers: options.headers });
    if (options.headers.Authorization !== "Bearer good") return jsonResponse({ error: "Unauthorized" }, 401);
    if (message.method === "initialize") {
      return jsonResponse({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } }, 200, { "mcp-session-id": "s1" });
    }
    if (message.method === "notifications/initialized") return jsonResponse({}, 202);
    return handlers(message);
  };
  return { fetch, seen };
}

test("the client initialises once, carries the session, and retries after refreshing a stale token", async () => {
  const { fetch, seen } = fakeServer((message) =>
    jsonResponse({ jsonrpc: "2.0", id: message.id, result: { structuredContent: { credits: 5 } } })
  );
  let token = "stale";
  const auth = { getAccessToken: async () => token, refresh: async () => (token = "good") };
  const client = createMcpClient({ fetch, url: "https://example.test/mcp", auth, clientInfo: { name: "t", version: "0" } });

  assert.deepEqual((await client.callTool("balance", {})).data, { credits: 5 });
  assert.deepEqual((await client.callTool("balance", {})).data, { credits: 5 });
  assert.equal(seen.filter((call) => call.message.method === "initialize" && call.headers.Authorization === "Bearer good").length, 1);
  const last = seen.at(-1);
  assert.equal(last.headers["Mcp-Session-Id"], "s1");
  assert.equal(last.headers["MCP-Protocol-Version"], "2025-06-18");
});

test("a tool failure becomes a ToolError carrying what the server said", async () => {
  const { fetch } = fakeServer((message) =>
    jsonResponse({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: "Not enough credits" }] } })
  );
  const auth = { getAccessToken: async () => "good", refresh: async () => "good" };
  const client = createMcpClient({ fetch, url: "https://example.test/mcp", auth, clientInfo: { name: "t", version: "0" } });
  await assert.rejects(client.callTool("generate_image", {}), (error) => error instanceof ToolError && /Not enough credits/.test(error.message));
});

test("normaliseModel keeps general models and drops utilities and studio-only entries", () => {
  const banana = normaliseModel({
    id: "nano_banana_pro",
    name: "Nano Banana Pro",
    provider_name: "Google",
    description: "Ultimate quality",
    output_type: "image",
    parameters: [{ name: "resolution", required: "optional", options: ["1k", "2k", "4k"], default: "2k" }],
    medias: [{ type: "image", roles: ["image_references"], description: "Reference images. At most 14. (array)" }],
    aspect_ratios: ["1:1", "16:9"],
    supports_unlim: true,
  });
  assert.equal(banana.referenceRole, "image_references");
  assert.equal(banana.maxReferences, 14);
  assert.deepEqual(banana.params.map((param) => [param.name, param.default]), [["resolution", "2k"]]);
  assert.equal(banana.supportsUnlimited, true);

  assert.equal(normaliseModel({ id: "topaz_image", aspect_ratios: [], provider_name: "", description: "" }), null);
  assert.equal(
    normaliseModel({
      id: "needs_type",
      provider_name: "Higgsfield",
      description: "x",
      aspect_ratios: ["1:1"],
      parameters: [{ name: "type", required: "required", options: ["a", "b"] }],
    }),
    null
  );
  assert.equal(normaliseModel({ id: "auto", provider_name: "OpenAI", description: "x", aspect_ratios: ["1:1"] }), null);
});

test("video models need a first-frame input and get their mode and durations worked out", () => {
  const kling = normaliseModel({
    id: "kling4_0",
    name: "Kling 4.0",
    provider_name: "Kling",
    description: "Video",
    output_type: "video",
    parameters: [
      { name: "mode", required: "optional", options: ["text-to-video", "image-to-video"], default: "text-to-video" },
      { name: "duration", required: "optional", type: "number", min: 3, max: 10, default: 10 },
    ],
    medias: [{ type: "image", roles: ["start_image", "image_references"] }],
    aspect_ratios: ["16:9", "9:16"],
  });
  assert.deepEqual(kling.fixed, { mode: "image-to-video" });
  assert.equal(kling.referenceRole, "start_image");
  const duration = kling.params.find((param) => param.name === "duration");
  assert.deepEqual(duration.options, ["3", "4", "5", "6", "8", "10"]);
  assert.equal(duration.numeric, true);

  const textOnly = normaliseModel({
    id: "text_only_video",
    provider_name: "X",
    description: "Video",
    output_type: "video",
    medias: [{ type: "image", roles: ["image_references"] }],
    aspect_ratios: ["16:9"],
  });
  assert.equal(textOnly, null);
});

test("waitForJobs reports each job and stops when all have finished", async () => {
  const replies = [
    { jobs: [{ index: 0, job_id: "a", status: "in_progress" }], all_terminal: false, poll_after_seconds: 0.001 },
    { jobs: [{ index: 0, job_id: "a", status: "completed", result_url: "https://cdn.test/a.png", file_name: "a.png" }], all_terminal: true },
  ];
  const mcp = { callTool: async () => ({ data: replies.shift(), text: "" }) };
  const higgsfield = createHiggsfield({ mcp, fetch: async () => jsonResponse({}) });
  const updates = [];
  const states = await higgsfield.waitForJobs(["a"], { onUpdate: (current) => updates.push(current[0].status) });
  assert.deepEqual(updates, ["in_progress", "completed"]);
  assert.equal(states[0].ok, true);
  assert.equal(states[0].url, "https://cdn.test/a.png");
});

test("a blocked result is reported as not ok, with its reason", async () => {
  const mcp = { callTool: async () => ({ data: { jobs: [{ index: 0, job_id: "a", status: "nsfw", error: "Blocked" }], all_terminal: true }, text: "" }) };
  const higgsfield = createHiggsfield({ mcp, fetch: async () => jsonResponse({}) });
  const [state] = await higgsfield.waitForJobs(["a"], {});
  assert.equal(state.ok, false);
  assert.equal(state.error, "Blocked");
});
