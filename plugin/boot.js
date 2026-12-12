// Loaded before everything else, with no dependencies, so that a startup failure is shown
// in the panel instead of leaving it blank.
//
// It also keeps a short diagnostic log. The log is written to disk only when a file named
// "debug.on" exists in the plugin's data folder; it never contains sign-in tokens, prompts'
// images or anything else private beyond status lines and error messages.

(function () {
  var lines = [];
  var logFile = null;
  var writing = Promise.resolve();

  function text(part) {
    if (typeof part === "string") return part;
    try {
      return JSON.stringify(part);
    } catch (error) {
      return String(part);
    }
  }

  function flush() {
    if (!logFile) return;
    writing = writing
      .then(function () {
        return logFile.write(lines.join("\n") + "\n");
      })
      .catch(function () {});
  }

  window.hfLog = function () {
    var parts = Array.prototype.slice.call(arguments).map(text);
    lines.push(new Date().toISOString() + " " + parts.join(" "));
    if (lines.length > 400) lines.shift();
    flush();
  };

  window.hfFatal = function (error) {
    var message = (error && (error.message || String(error))) || "Unknown error";
    window.hfLog("fatal", (error && error.stack) || message);
    var element = document.getElementById("fatal");
    if (element) {
      element.textContent = "The panel could not start: " + message;
      element.classList.remove("hidden");
    }
  };

  window.addEventListener("error", function (event) {
    window.hfLog("uncaught", event && event.message, event && event.filename, event && event.lineno);
  });
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event && event.reason;
    window.hfLog("unhandled", (reason && reason.stack) || String(reason));
  });

  (async function () {
    try {
      var folder = await require("uxp").storage.localFileSystem.getDataFolder();
      await folder.getEntry("debug.on");
      logFile = await folder.createFile("debug.log", { overwrite: true });
      window.hfDebug = true;
      flush();
    } catch (error) {
      // No debug.on file: logging stays in memory only.
    }
  })();
})();
