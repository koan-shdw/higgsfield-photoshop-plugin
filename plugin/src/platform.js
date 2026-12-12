// The few things the shared code needs from the Photoshop plugin runtime (UXP).

const uxp = require("uxp");

function bytesToText(value) {
  if (typeof value === "string") return value;
  if (!value) return null;
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return text;
}

/**
 * Sign-in tokens go in the operating system's protected store.
 * If that is unavailable they fall back to the plugin's own local storage.
 */
const tokenStorage = {
  async getItem(key) {
    try {
      const value = await uxp.storage.secureStorage.getItem(key);
      if (value !== null && value !== undefined) return bytesToText(value);
    } catch (error) {
      // fall through to local storage
    }
    return localStorage.getItem(key);
  },
  async setItem(key, value) {
    try {
      await uxp.storage.secureStorage.setItem(key, value);
      localStorage.removeItem(key);
    } catch (error) {
      localStorage.setItem(key, value);
    }
  },
  async removeItem(key) {
    try {
      await uxp.storage.secureStorage.removeItem(key);
    } catch (error) {
      // nothing stored there
    }
    localStorage.removeItem(key);
  },
};

function randomBytes(count) {
  const bytes = new Uint8Array(count);
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("This version of Photoshop cannot create a secure sign-in. Update Photoshop and try again.");
  }
  crypto.getRandomValues(bytes);
  return bytes;
}

async function openInBrowser(url, reason) {
  await uxp.shell.openExternal(url, reason);
}

/** Small JSON settings store on top of localStorage. */
const settings = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`hfps.${key}`);
      return raw === null || raw === undefined ? fallback : JSON.parse(raw);
    } catch (error) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`hfps.${key}`, JSON.stringify(value));
    } catch (error) {
      // Settings are a convenience; failing to save one must not break the panel.
    }
  },
  remove(key) {
    localStorage.removeItem(`hfps.${key}`);
  },
};

module.exports = { tokenStorage, randomBytes, openInBrowser, settings, version: uxp.versions && uxp.versions.plugin };
