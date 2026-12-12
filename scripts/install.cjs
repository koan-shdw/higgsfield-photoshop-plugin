#!/usr/bin/env node
// Builds the .ccx and installs it with Adobe's own plugin installer (the tool Creative Cloud
// uses). Handy while developing: node scripts/install.cjs
//
// Photoshop usually picks the new build up without a restart; if the panel still shows the
// old one, restart Photoshop.

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const INSTALLERS = {
  win32: "C:\\Program Files\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
  darwin:
    "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent",
};

const installer = INSTALLERS[process.platform];
if (!installer || !fs.existsSync(installer)) {
  console.error("Adobe's plugin installer was not found. Install Creative Cloud, or double-click the .ccx file in dist/.");
  process.exit(1);
}

execFileSync(process.execPath, [path.join(__dirname, "package.cjs")], { cwd: ROOT, stdio: "inherit" });
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin", "manifest.json"), "utf8"));
const ccx = path.join(ROOT, "dist", `higgsfield-photoshop-plugin-${version}.ccx`);
const flag = process.platform === "win32" ? "/install" : "--install";
execFileSync(installer, [flag, ccx], { stdio: "inherit" });
