#!/usr/bin/env node
// Developer harness: runs the plugin's own sign-in and Higgsfield client from Node,
// so the network layer can be checked without Photoshop.
//
//   node scripts/dev.cjs signin              sign in through the browser (loopback redirect)
//   node scripts/dev.cjs tools               list the server's tools
//   node scripts/dev.cjs call <tool> [json]  call one tool and print the reply
//   node scripts/dev.cjs signout
//
// Tokens are kept in .dev/store.json, which is git-ignored. Never commit it.

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const { createAuth, RESOURCE } = require("../plugin/src/oauth.js");
const { createMcpClient } = require("../plugin/src/mcp.js");
const { createHiggsfield } = require("../plugin/src/higgsfield.js");

const STORE_FILE = path.join(__dirname, "..", ".dev", "store.json");
const LOOPBACK_PORT = 38917;
const LOOPBACK_REDIRECT = `http://127.0.0.1:${LOOPBACK_PORT}/callback`;
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
  } catch (error) {
    return {};
  }
}

const storage = {
  async getItem(key) {
    const value = readStore()[key];
    return value === undefined ? null : value;
  },
  async setItem(key, value) {
    const store = readStore();
    store[key] = value;
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
  },
  async removeItem(key) {
    const store = readStore();
    delete store[key];
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
  },
};

function makeAuth(redirectUri) {
  return createAuth({
    fetch,
    storage,
    randomBytes: (count) => new Uint8Array(crypto.randomBytes(count)),
    redirectUri,
  });
}

function makeClient() {
  const auth = makeAuth();
  return createMcpClient({
    fetch,
    url: RESOURCE,
    auth,
    clientInfo: { name: "higgsfield-photoshop-plugin-dev", version: "0.0.0" },
  });
}

function openInBrowser(url) {
  if (process.platform === "win32") {
    spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

async function signIn() {
  const auth = makeAuth(LOOPBACK_REDIRECT);
  const { url } = await auth.beginSignIn();

  const pasted = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("Nobody finished the sign-in in the browser within 10 minutes."));
    }, SIGN_IN_TIMEOUT_MS);
    const server = http.createServer((request, response) => {
      const requestUrl = new URL(request.url, LOOPBACK_REDIRECT);
      if (requestUrl.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const code = requestUrl.searchParams.get("code");
      const failure = requestUrl.searchParams.get("error_description") || requestUrl.searchParams.get("error");
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        code
          ? "<h1>Signed in.</h1><p>You can close this tab.</p>"
          : `<h1>Sign-in did not finish.</h1><p>${String(failure || "No code came back.").replace(/</g, "&lt;")}</p>`
      );
      clearTimeout(timer);
      server.close();
      if (code) resolve(`${code}~${requestUrl.searchParams.get("state") || ""}`);
      else reject(new Error(failure || "No code came back."));
    });
    server.listen(LOOPBACK_PORT, "127.0.0.1", () => {
      console.log("Opening the browser. Approve the request there.");
      openInBrowser(url);
    });
  });

  await auth.finishSignIn(pasted);
  console.log("Signed in. Tokens saved to .dev/store.json");
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "signin") {
    await signIn();
  } else if (command === "signout") {
    await makeAuth().signOut();
    console.log("Signed out.");
  } else if (command === "tools") {
    const tools = await makeClient().listTools();
    for (const tool of tools) console.log(tool.name);
    console.log(`${tools.length} tools`);
  } else if (command === "call") {
    const [name, json] = rest;
    const started = Date.now();
    const reply = await makeClient().callTool(name, json ? JSON.parse(json) : {});
    console.log(JSON.stringify(reply.data !== null ? reply.data : reply.text, null, 2));
    if (reply.raw && reply.raw.structuredContent) console.error("(structured content)");
    console.error(`${Date.now() - started} ms`);
  } else if (command === "models") {
    const higgsfield = createHiggsfield({ mcp: makeClient(), fetch });
    const models = await higgsfield.listModels(rest[0] || "image");
    for (const model of models) {
      const settings = model.params.map((param) => `${param.name}[${param.options.join(",")}]=${param.default}`).join(" ");
      console.log(
        `${model.id} | ${model.name} | refs ${model.referenceRole || "-"} x${model.maxReferences} | ${model.ratios.length} ratios | ${settings}` +
          (Object.keys(model.fixed).length ? ` | fixed ${JSON.stringify(model.fixed)}` : "")
      );
    }
    console.log(`${models.length} models`);
  } else if (command === "edit") {
    // node scripts/dev.cjs edit <image file> <model> <prompt>   — the whole round trip the panel makes
    const [file, model, ...words] = rest;
    const higgsfield = createHiggsfield({ mcp: makeClient(), fetch });
    const bytes = new Uint8Array(fs.readFileSync(file));
    const contentType = /\.png$/i.test(file) ? "image/png" : "image/jpeg";
    const mediaId = await higgsfield.uploadImage(bytes, { filename: path.basename(file), contentType });
    console.log("uploaded", mediaId);
    const models = await higgsfield.listModels("image");
    const chosen = models.find((item) => item.id === model);
    const params = {
      model,
      prompt: words.join(" "),
      aspect_ratio: "1:1",
      count: 1,
      use_unlim: false,
      medias: [{ role: chosen.referenceRole, value: mediaId }],
    };
    console.log("estimate", await higgsfield.estimate("image", params), "credits");
    const { jobIds, adjustments } = await higgsfield.submit("image", params);
    console.log("jobs", jobIds, adjustments || "");
    const states = await higgsfield.waitForJobs(jobIds, {
      onUpdate: (current) => console.log(current.map((state) => state.status).join(", ")),
    });
    for (const state of states) {
      if (!state.ok) {
        console.log("failed:", state.status, state.error);
        continue;
      }
      const target = path.join(__dirname, "..", ".dev", state.fileName || `${state.jobId}.png`);
      fs.writeFileSync(target, Buffer.from(await (await fetch(state.url)).arrayBuffer()));
      console.log("saved", target);
    }
  } else {
    console.log("Usage: node scripts/dev.cjs signin | signout | tools | models [image|video] | call <tool> [json] | edit <file> <model> <prompt>");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`${error.name}: ${error.message}`);
  process.exitCode = 1;
});
