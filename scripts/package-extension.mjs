#!/usr/bin/env node
/**
 * Packages extension/ into dist/<slug>-v<version>-chromium.zip after validating
 * manifest.json and verifying that every declared asset exists.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extDir = path.join(rootDir, "extension");
const distDir = path.join(rootDir, "dist");
const manifestPath = path.join(extDir, "manifest.json");

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const requiredPaths = [];

if (manifest.background?.service_worker) requiredPaths.push(manifest.background.service_worker);
if (manifest.action?.default_popup) requiredPaths.push(manifest.action.default_popup);
for (const entry of manifest.content_scripts ?? []) {
  for (const file of entry.js ?? []) requiredPaths.push(file);
  for (const file of entry.css ?? []) requiredPaths.push(file);
}
for (const icon of Object.values(manifest.icons ?? {})) requiredPaths.push(icon);

const missing = requiredPaths.filter((rel) => !fs.existsSync(path.join(extDir, rel)));
if (missing.length > 0) {
  console.error("Missing files referenced in manifest.json:", missing);
  process.exit(1);
}

fs.mkdirSync(distDir, { recursive: true });
const slug = path.basename(rootDir);
const outZip = path.join(distDir, `${slug}-v${manifest.version}-chromium.zip`);
if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

execFileSync("zip", ["-r", "-q", outZip, "."], { cwd: extDir, stdio: "inherit" });
const sizeKb = (fs.statSync(outZip).size / 1024).toFixed(1);
console.log(`Packaged ${manifest.name} v${manifest.version} -> ${outZip} (${sizeKb} KB)`);
