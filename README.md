# Higgsfield Photoshop Plugin (unofficial)

Generate and edit images inside Photoshop with the models on your own Higgsfield plan: Nano Banana, GPT Image, Seedream, FLUX and the rest of Higgsfield's catalogue. Select an area, describe the change, and the result comes back as a masked Smart Object sitting exactly where it belongs.

Free and open source (MIT). **This is a community project. It is not made by, affiliated with or endorsed by Higgsfield or Adobe.**

## What it does

- **Edit what is on the canvas.** With no selection the whole canvas is sent; with a selection, the selection plus some surrounding context is sent, and the result is masked to the selection with a soft edge.
- **Places results as Smart Objects**, scaled by one factor (never stretched) onto the area they were made for. Each generation is a single step in the History panel.
- **Every general-purpose image model on your account**, loaded live from Higgsfield, so new models appear by themselves. The settings shown (resolution, quality, background and so on) change with the model.
- **Reference images**: add files, or use the current layer.
- **Up to four images per request**, each placed as its own layer.
- **Video**: turn the canvas or a selection into a clip with Higgsfield's video models, then save the file.
- **Price before you press**: the panel shows what Higgsfield will charge for the current settings.
- **Keeps working while you do**: generations run in the background and several can run at once.
- Prompt history, a "foreground colour into prompt" button, workspace switching, and a menu command you can give a keyboard shortcut.

## What you need

- Photoshop 2025 (version 26) or later.
- A Higgsfield account on a paid plan. Higgsfield only allows connections like this one on paid plans.

This is an early release, tested on Windows with Photoshop 2027 only. Checked there end to end: connecting, editing a whole canvas, editing a selection, using a layer as a reference, and the price line. Written but not yet tried inside Photoshop: adding reference files, several images per request, generating and saving video from the panel, opening a result with no document open, and switching workspace. macOS has not been tried at all. Please report what you find in [Issues](https://github.com/koan-shdw/higgsfield-photoshop-plugin/issues).

## Install

1. Download the newest `.ccx` file from the [Releases page](https://github.com/koan-shdw/higgsfield-photoshop-plugin/releases).
2. Double-click it. Creative Cloud opens and asks whether to install a plugin from outside the Marketplace; choose to install it.
3. In Photoshop, open **Plugins → Higgsfield Photoshop Plugin (unofficial) → Higgsfield (unofficial)**. If Photoshop was already running and the menu item is missing, restart Photoshop.

## Connect your account

1. Press **Connect Higgsfield** in the panel. Photoshop asks whether the plugin may open a web address; choose **Allow**. Your browser opens Higgsfield's own sign-in page.
2. Press **Continue** there. Higgsfield labels the plugin an "unverified app" because it is a community project. The browser then shows a short code.
3. Copy the code, paste it into the panel and press **Finish connecting**.

You only do this once. To disconnect, open the panel menu (⋯) and choose **Sign out**.

## Use it

1. Open an image. Optionally make a selection around what you want to change.
2. Type what you want, pick a model, and press **Generate**.
3. Keep working. When the result is ready it is placed as a new layer. If you have switched to another document in the meantime, the job waits with a **Place** button.

Things worth knowing:

- **Shape** is normally *Match canvas*: the plugin picks the supported aspect ratio closest to the area being sent. The label beside the toolbar shows what will be sent, for example `Selection · 4:3`.
- Untick **Send the canvas to the model** to generate from the prompt alone. The result still lands in the selection or canvas.
- With no document open, the result opens as a new document.
- **Cancel** stops the panel waiting. Higgsfield offers no way to stop a job that has started, so it may still finish and use credits; you will find it in your Higgsfield library.
- **Use Unlimited where a model has it** (panel menu) spends your Unlimited allowance instead of credits on models that have one. Higgsfield then makes one image per request.
- **Workspace** (panel menu, shown when you belong to more than one) is remembered by Higgsfield for every app connected to your account, not only this plugin.
- To give generating a shortcut: **Edit → Keyboard Shortcuts**, then find *Generate with the current prompt* under Plugins.

## What it does not do (yet)

- No layer separation and no chat or agent mode.
- No drag-and-drop of files into the panel; use the **+** button.
- The canvas is sent as a JPEG with its longer side at most 2048 pixels. Results are whatever size the model returns, scaled to fit.
- Results in formats Photoshop cannot place (SVG, GIF) are left in your Higgsfield library.

## Privacy and security

- The plugin talks only to Higgsfield: `mcp.higgsfield.ai` and `higgsfield.ai` for sign-in and requests, `upload.higgsfield.ai` for uploads, and Higgsfield's CloudFront addresses for downloading results. Nothing goes to the plugin's authors or to anyone else. There is no analytics.
- What is sent: your prompt, the part of the canvas being edited, and any reference images you add.
- Sign-in uses OAuth with PKCE. The plugin never sees your Higgsfield password. Its sign-in tokens are kept in Photoshop's secure storage for this plugin on your computer.
- The two small pages this project hosts on GitHub Pages ([`docs/`](docs/)) only exist so sign-in can finish: one identifies the plugin to Higgsfield, the other displays the one-time code for you to copy. That page is static, loads nothing from elsewhere, and the code it shows is useless without a secret that never leaves your copy of the plugin.

## The fine print

This plugin uses the same connection Higgsfield offers to AI assistants (its MCP server). Higgsfield allows other clients to use it, and your use of it falls under Higgsfield's own terms, including its Developer Terms. Higgsfield can change or withdraw that connection at any time, which could stop this plugin working. You are responsible for what you generate and for the credits it uses.

Higgsfield, Photoshop and the model names belong to their owners and are used here only to say what the plugin works with.

## Troubleshooting

- **"Your Higgsfield sign-in ended"**: press Connect and sign in again.
- **A result will not place**: Photoshop was busy (for example in the middle of a transform). Finish what you were doing and press **Place** on the job.
- **Something else**: create an empty file named `debug.on` in the plugin's data folder and restart Photoshop. The plugin then writes `debug.log` next to it, containing status lines and error messages only (never your sign-in tokens or images). Attach it to a [GitHub issue](https://github.com/koan-shdw/higgsfield-photoshop-plugin/issues). The data folder is:
  - Windows: `%APPDATA%\Adobe\UXP\PluginsStorage\PHSP\<number>\External\higgsfield-photoshop-plugin\PluginData`
  - macOS: `~/Library/Application Support/Adobe/UXP/PluginsStorage/PHSP/<number>/External/higgsfield-photoshop-plugin/PluginData`

## For developers

There is no build step and there are no dependencies; the plugin is plain JavaScript that Photoshop loads as is.

```
plugin/            the plugin itself (load this folder in Adobe's UXP Developer Tool)
  src/oauth.js       sign-in
  src/mcp.js         the connection to Higgsfield (a small MCP client)
  src/higgsfield.js  models, uploads, generations
  src/geometry.js    what area to send and where the result goes
  src/ps.js          everything that touches Photoshop
  src/panel.js       the panel
docs/              the sign-in pages served by GitHub Pages
scripts/           packaging and developer tools
test/              tests for everything that does not need Photoshop
```

```
npm test                    run the tests (Node 20 or later)
node scripts/package.cjs    build dist/*.ccx
node scripts/install.cjs    build and install with Adobe's plugin installer
node scripts/dev.cjs        sign in and call Higgsfield from the command line, without Photoshop
```

If you fork this and change the sign-in pages or host them elsewhere, change `CLIENT_ID` and `REDIRECT_URI` in `plugin/src/oauth.js` to your own addresses; Higgsfield identifies the plugin by that address.

Contributions are welcome. The code in this repository was written from scratch for this project.

## Licence

[MIT](LICENSE)
