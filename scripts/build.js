#!/usr/bin/env node
// Builds one client's copy of the app into dist/.
//   CLIENT=chequers node scripts/build.js
// No dependencies, so it runs as-is on Cloudflare Pages, Netlify or a Mac.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const client = process.env.CLIENT || "chequers";
const clientDir = path.join(root, "clients", client);
const out = path.join(root, "dist");

if (!fs.existsSync(path.join(clientDir, "client.json"))) {
  console.error(`No clients/${client}/client.json. Available: ${fs.readdirSync(path.join(root, "clients")).join(", ")}`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(path.join(clientDir, "client.json"), "utf8"));
const required = ["appName", "shortName", "themeColor"];
for (const k of required) if (!cfg[k]) { console.error(`client.json is missing "${k}"`); process.exit(1); }

const icons = ["icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png"];
for (const f of icons) {
  if (!fs.existsSync(path.join(clientDir, f))) {
    console.error(`clients/${client}/${f} is missing. Make the icons with tools/icon-maker.html.`);
    process.exit(1);
  }
}

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "icons"), { recursive: true });

// app/index.html is the desktop app's page, copied unchanged from the desktop
// source (Updates/<version>/source/app/index.html). The web-only parts are
// added here, so updating the page is just copying the new file in.
const headExtra = `
<link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="${esc(cfg.themeColor)}">
<link rel="icon" type="image/png" sizes="192x192" href="icons/icon-192.png">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${esc(cfg.shortName)}">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<script src="client-config.js"></script>`;
const bodyExtra = `
<script>
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
}
</script>`;
let html = fs.readFileSync(path.join(root, "app", "index.html"), "utf8");
if (!/<head>/i.test(html) || !/<\/body>/i.test(html)) { console.error("app/index.html has no <head> or </body>"); process.exit(1); }
html = html
  .replace(/<head>/i, m => m + headExtra)
  .replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${esc(cfg.appName)}</title>`)
  .replace(/<\/body>(?![\s\S]*<\/body>)/i, m => bodyExtra + "\n" + m);
// The online copy has to run inside the app's main script, because the app
// keeps its data and functions (state, persist, renderAll...) private to that
// script. It goes in just before the script's closing "})();".
const MAIN_END = /(window\.addEventListener\("focus", applyBackupFlashState\);\s*\n)(\}\)\(\);\s*\n<\/script>)/g;
// 1.0.6: the desktop page may already carry the online copy (between "BEGIN online copy" and
// "END online copy"); it is then replaced with this repository's app/cloud-sync.js, never added twice.
html = html.replace(/\r?\n\/\/ ==== BEGIN online copy[^\r\n]*\r?\n[\s\S]*?\r?\n\/\/ ==== END online copy ====\r?\n/, "\n");
if (/BEGIN online copy|END online copy/.test(html)) { console.error("app/index.html: the online copy markers are damaged"); process.exit(1); }
const ends = html.match(MAIN_END) || [];
if (ends.length !== 1) { console.error("app/index.html: can't find the end of the main script (found " + ends.length + ") to add the online copy"); process.exit(1); }
const cloudSync = fs.readFileSync(path.join(root, "app", "cloud-sync.js"), "utf8");
if (/<\/script/i.test(cloudSync)) { console.error("app/cloud-sync.js must not contain </script"); process.exit(1); }
html = html.replace(MAIN_END, (m, a, b) => a + "\n" + cloudSync + "\n" + b);
fs.writeFileSync(path.join(out, "index.html"), html);

// 1.3.5: the version that is on the website now, for Settings > Check now on iPhones and iPads. It is read
// straight from the website, so it is not in the worker's file list below, and _headers says never keep it.
const version = (html.match(/\bvar APP_VERSION = "(\d+\.\d+\.\d+(?:\.\d+)?)";/) || [])[1];
if (!version) { console.error("app/index.html: can't find its APP_VERSION"); process.exit(1); }
fs.writeFileSync(path.join(out, "version.json"), JSON.stringify({ version }) + "\n");

// 1.0.6: signed desktop page updates (made by the desktop project's tools/update-signing/make-release.js),
// served at /desktop/update.json. Only update.json and index-<version>.html are copied.
const desk = path.join(root, "desktop");
if (fs.existsSync(desk)) {
  fs.mkdirSync(path.join(out, "desktop"), { recursive: true });
  for (const f of fs.readdirSync(desk)) if (f === "update.json" || /^index-\d+\.\d+\.\d+(\.\d+)?\.html$/.test(f)) {
    fs.copyFileSync(path.join(desk, f), path.join(out, "desktop", f));
    // also as .page: Cloudflare redirects .html addresses, and functions/desktop/[file].js
    // serves this copy at the .html address instead, so the app's download isn't redirected
    if (f !== "update.json") fs.copyFileSync(path.join(desk, f), path.join(out, "desktop", f.replace(/\.html$/, ".page")));
  }
}

// 1.2.3: the newest Help guides (PDF), published with every version and linked from the app's Help
// menu and ⋮ menu as "(newest, online)". Only .pdf files are copied.
const guides = path.join(root, "guides");
if (fs.existsSync(guides)) {
  fs.mkdirSync(path.join(out, "guides"), { recursive: true });
  for (const f of fs.readdirSync(guides)) if (/\.pdf$/i.test(f)) fs.copyFileSync(path.join(guides, f), path.join(out, "guides", f));
}

fs.writeFileSync(path.join(out, "client-config.js"),
  `window.LEDGER_CLIENT = ${JSON.stringify(cfg, null, 2)};\n` +
  // the desktop app gets these settings from brand/brand.json through its preload bridge
  `window.klBrand = window.LEDGER_CLIENT.brand || {};\n`);


fs.writeFileSync(path.join(out, "manifest.webmanifest"), JSON.stringify({
  name: cfg.appName,
  short_name: cfg.shortName,
  description: cfg.description || `${cfg.appName}: stock, suppliers, recipes and orders.`,
  start_url: "./",
  scope: "./",
  display: "standalone",
  orientation: "any",
  background_color: cfg.backgroundColor || "#ffffff",
  theme_color: cfg.themeColor,
  icons: [
    { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
  ]
}, null, 2));

for (const f of icons) fs.copyFileSync(path.join(clientDir, f), path.join(out, "icons", f));
fs.copyFileSync(path.join(root, "_headers"), path.join(out, "_headers")); // hosting rules (see _headers)

// Each cached file's SHA-256 goes into the worker, and the release id is a
// hash of all of them, so any change makes a new worker and devices update.
const crypto = require("crypto");
const sha = buf => crypto.createHash("sha256").update(buf).digest("hex");
const assets = {};
for (const [url, f] of [["./", "index.html"], ["./client-config.js", "client-config.js"],
  ["./manifest.webmanifest", "manifest.webmanifest"], ...icons.map(i => ["./icons/" + i, "icons/" + i])]) {
  assets[url] = sha(fs.readFileSync(path.join(out, f)));
}
const swSource = fs.readFileSync(path.join(root, "sw.js"), "utf8");
const buildId = `${client}-${sha(JSON.stringify(assets) + swSource).slice(0, 16)}`;
fs.writeFileSync(path.join(out, "sw.js"), swSource.replace(/__BUILD_ID__/g, () => buildId).replace(/__ASSETS__/g, () => JSON.stringify(assets, null, 2)));

console.log(`Built "${cfg.appName}" (${client}) into dist/  [${buildId}]`);
