// Entry point. The panel itself lives in src/panel.js; loading it here means a failure
// to start is reported in the panel (see boot.js) rather than leaving it blank.

try {
  require("./src/panel.js");
} catch (error) {
  window.hfFatal(error);
}
