// Sign-in to Higgsfield: OAuth 2.1 authorization code with PKCE, as a public client.
//
// The plugin cannot receive a browser redirect, so the redirect lands on a static page
// (docs/callback) that shows the one-time code for the user to paste into the panel.
// The code is useless without the PKCE verifier, which never leaves this plugin.

const { sha256, base64UrlEncode } = require("./sha256.js");

const RESOURCE = "https://mcp.higgsfield.ai/mcp";
const RESOURCE_METADATA_URL = "https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp";
const CLIENT_ID = "https://koan-shdw.github.io/higgsfield-photoshop-plugin/client-metadata.json";
const REDIRECT_URI = "https://koan-shdw.github.io/higgsfield-photoshop-plugin/callback/";
const SCOPE = "openid email offline_access";

// Used when discovery is unreachable. Matches what Higgsfield published in December 2026.
const FALLBACK_ENDPOINTS = {
  issuer: "https://higgsfield.ai/_clerk",
  authorization_endpoint: "https://higgsfield.ai/_clerk/oauth/authorize",
  token_endpoint: "https://higgsfield.ai/_clerk/oauth/token",
  revocation_endpoint: "https://higgsfield.ai/_clerk/oauth/token/revoke",
};

const TOKENS_KEY = "hfps.tokens";
const PENDING_KEY = "hfps.pendingSignIn";
const PENDING_LIFETIME_MS = 15 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;

class SignInRequiredError extends Error {
  constructor(message) {
    super(message || "Sign in to Higgsfield to continue.");
    this.name = "SignInRequiredError";
  }
}

function formBody(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

/**
 * @param {object} deps
 * @param {typeof fetch} deps.fetch
 * @param {{getItem(key:string):Promise<string|null>, setItem(key:string,value:string):Promise<void>, removeItem(key:string):Promise<void>}} deps.storage
 * @param {(count:number)=>Uint8Array} deps.randomBytes
 * @param {string} [deps.redirectUri]
 */
function createAuth(deps) {
  const { fetch, storage, randomBytes } = deps;
  const redirectUri = deps.redirectUri || REDIRECT_URI;
  let endpoints = null;
  let tokens;
  let refreshing = null;

  async function discover() {
    if (endpoints) return endpoints;
    try {
      const resource = await (await fetch(RESOURCE_METADATA_URL, { headers: { Accept: "application/json" } })).json();
      const issuer = String(resource.authorization_servers[0]).replace(/\/$/, "");
      const response = await fetch(`${issuer}/.well-known/oauth-authorization-server`, {
        headers: { Accept: "application/json" },
      });
      const found = await response.json();
      if (!found.authorization_endpoint || !found.token_endpoint) throw new Error("incomplete metadata");
      endpoints = found;
    } catch (error) {
      endpoints = FALLBACK_ENDPOINTS;
    }
    return endpoints;
  }

  async function loadTokens() {
    if (tokens !== undefined) return tokens;
    try {
      const raw = await storage.getItem(TOKENS_KEY);
      tokens = raw ? JSON.parse(raw) : null;
    } catch (error) {
      tokens = null;
    }
    return tokens;
  }

  async function saveTokens(response) {
    const previous = tokens || {};
    tokens = {
      access_token: response.access_token,
      // Some servers rotate the refresh token, others keep the first one.
      refresh_token: response.refresh_token || previous.refresh_token || null,
      expires_at: Date.now() + (Number(response.expires_in) || 3600) * 1000,
    };
    await storage.setItem(TOKENS_KEY, JSON.stringify(tokens));
    return tokens;
  }

  async function clearTokens() {
    tokens = null;
    await storage.removeItem(TOKENS_KEY);
  }

  async function tokenRequest(fields) {
    const { token_endpoint: tokenEndpoint } = await discover();
    const response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: formBody({ ...fields, client_id: CLIENT_ID, resource: RESOURCE }),
    });
    let body = null;
    try {
      body = await response.json();
    } catch (error) {
      body = null;
    }
    if (!response.ok || !body || !body.access_token) {
      const error = new Error(
        (body && (body.error_description || body.error)) || `Higgsfield sign-in failed (HTTP ${response.status}).`
      );
      error.code = body && body.error;
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /** Starts a sign-in. Open the returned url in the user's browser. */
  async function beginSignIn() {
    const { authorization_endpoint: authorizationEndpoint } = await discover();
    const verifier = base64UrlEncode(randomBytes(48));
    const state = base64UrlEncode(randomBytes(18));
    const challenge = base64UrlEncode(sha256(verifier));
    await storage.setItem(PENDING_KEY, JSON.stringify({ verifier, state, redirectUri, startedAt: Date.now() }));
    const query = formBody({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirectUri,
      scope: SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    return { url: `${authorizationEndpoint}?${query}`, state };
  }

  async function readPending() {
    try {
      const pending = JSON.parse((await storage.getItem(PENDING_KEY)) || "null");
      if (pending && Date.now() - pending.startedAt < PENDING_LIFETIME_MS) return pending;
    } catch (error) {
      // fall through
    }
    return null;
  }

  async function hasPendingSignIn() {
    return Boolean(await readPending());
  }

  async function cancelSignIn() {
    await storage.removeItem(PENDING_KEY);
  }

  /**
   * Completes a sign-in with what the callback page showed: "<code>~<state>".
   * A bare code is accepted too.
   */
  async function finishSignIn(pasted) {
    const text = String(pasted || "").trim();
    if (!text) throw new Error("Paste the code from the browser first.");
    const pending = await readPending();
    if (!pending) throw new Error("That sign-in expired. Press Connect and try again.");

    const split = text.lastIndexOf("~");
    const code = split === -1 ? text : text.slice(0, split);
    const state = split === -1 ? null : text.slice(split + 1);
    if (state !== null && state !== pending.state) {
      throw new Error("That code belongs to a different sign-in. Press Connect and use the newest browser tab.");
    }

    let response;
    try {
      response = await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      });
    } catch (error) {
      if (error.code === "invalid_grant") {
        throw new Error("Higgsfield did not accept that code. It may have expired; press Connect and try again.");
      }
      throw error;
    }
    await storage.removeItem(PENDING_KEY);
    await saveTokens(response);
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const current = await loadTokens();
      if (!current || !current.refresh_token) {
        await clearTokens();
        throw new SignInRequiredError();
      }
      try {
        const response = await tokenRequest({ grant_type: "refresh_token", refresh_token: current.refresh_token });
        return (await saveTokens(response)).access_token;
      } catch (error) {
        if (error.code === "invalid_grant" || error.code === "invalid_client" || error.status === 401) {
          await clearTokens();
          throw new SignInRequiredError("Your Higgsfield sign-in ended. Connect again to continue.");
        }
        throw error;
      }
    })();
    try {
      return await refreshing;
    } finally {
      refreshing = null;
    }
  }

  /** A usable access token, refreshed first when it is about to expire. */
  async function getAccessToken() {
    const current = await loadTokens();
    if (!current || !current.access_token) throw new SignInRequiredError();
    if (current.expires_at - Date.now() > EXPIRY_MARGIN_MS) return current.access_token;
    return refresh();
  }

  async function isSignedIn() {
    const current = await loadTokens();
    return Boolean(current && current.access_token);
  }

  async function signOut() {
    const current = await loadTokens();
    const { revocation_endpoint: revocationEndpoint } = await discover();
    if (current && revocationEndpoint) {
      const token = current.refresh_token || current.access_token;
      try {
        await fetch(revocationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: formBody({ token, client_id: CLIENT_ID }),
        });
      } catch (error) {
        // Revoking is best effort; the local copy is removed either way.
      }
    }
    await clearTokens();
    await storage.removeItem(PENDING_KEY);
  }

  return {
    beginSignIn,
    finishSignIn,
    hasPendingSignIn,
    cancelSignIn,
    getAccessToken,
    refresh,
    isSignedIn,
    signOut,
  };
}

module.exports = { createAuth, SignInRequiredError, RESOURCE, CLIENT_ID, REDIRECT_URI };
