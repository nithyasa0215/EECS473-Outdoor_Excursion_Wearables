/**
 * Copies the built app into the Xcode project.
 *
 * `npx cap sync ios` also runs xcodebuild clean, which sits forever while
 * Xcode has this project open. The native plugins are already in the project,
 * so the phone only needs the new web files.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "out");
const publicDir = join(root, "ios/App/App/public");
const configPath = join(root, "ios/App/App/capacitor.config.json");
const cordovaConfigPath = join(root, "ios/App/App/config.xml");

if (!existsSync(join(outDir, "index.html"))) {
  console.error("The built app is missing. Run npm run cap:sync to build it.");
  process.exit(1);
}

console.log("Copying the app into the Xcode project.");
rmSync(publicDir, { recursive: true, force: true });
mkdirSync(publicDir, { recursive: true });
cpSync(outDir, publicDir, { recursive: true });
writeFileSync(join(publicDir, "cordova.js"), "");
writeFileSync(join(publicDir, "cordova_plugins.js"), "");

const config = JSON.parse(readFileSync(join(root, "capacitor.config.json"), "utf8"));
config.packageClassList = ["BluetoothLe"];
writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);
// The Xcode target bundles Capacitor's Cordova config even with no Cordova plugins.
writeFileSync(cordovaConfigPath, `<?xml version="1.0" encoding="utf-8"?>
<widget version="1.0.0" xmlns="http://www.w3.org/ns/widgets" xmlns:cdv="http://cordova.apache.org/ns/1.0">
  <access origin="*" />
</widget>
`);
console.log("Copied. Press Run in Xcode.");
