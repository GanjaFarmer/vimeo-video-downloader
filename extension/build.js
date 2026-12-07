// Canonical build script used across legacy extensions.
//
// Goals:
// - Source stays LOG_LEVEL="debug" for local dev.
// - Packaged ZIP artifacts automatically force LOG_LEVEL="error" (or $SERP_BUILD_LOG_LEVEL).
// - No external Node deps required (uses PowerShell Compress-Archive).
//
// Drop this into an app folder as build.js.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execSync } = require("child_process");

const appName = path.basename(__dirname);
const outputDir = path.join(__dirname, "release");
const zipFileName = `${appName}.zip`;

let sourceDir = ".";

function readPackageJson() {
  try {
    const file = path.join(__dirname, "package.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.warn("Could not parse package.json:", error && error.message);
    return null;
  }
}

function maybeRunBuild(packageJson) {
  if (!packageJson || !packageJson.scripts || !packageJson.scripts.build) {
    console.log("No build script found. Packaging source files directly.");
    return;
  }

  console.log("Running npm run build...");
  execSync("npm run build", { stdio: "inherit", cwd: __dirname });

  if (fs.existsSync(path.join(__dirname, "dist"))) {
    sourceDir = "dist";
    console.log("Using built output from dist/.");
  }
}

function cleanReleaseDir() {
  if (fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outputDir, { recursive: true });
}

function writeBuildInfo(packageJson) {
  const buildInfo = {
    appName,
    version: (packageJson && packageJson.version) || "2.1.0",
    buildDate: new Date().toISOString(),
    sourceDir,
    note: "Packaged extension for manual install",
    buildLogLevel: String(process.env.SERP_BUILD_LOG_LEVEL || "error").toLowerCase(),
  };

  fs.writeFileSync(
    path.join(outputDir, "build-info.json"),
    JSON.stringify(buildInfo, null, 2),
  );
}

function normalizeRelPath(relPath) {
  return String(relPath || "").replace(/\\/g, "/");
}

function isIgnoredDir({ name, relPath }) {
  if ([
    "node_modules",
    "release",
    ".git",
    ".output",
    ".wxt",
  ].includes(name)) {
    return true;
  }

  // Only skip top-level source/docs folders.
  // Nested vendor/runtime paths like modules/mediabunny/dist/modules/src must be preserved.
  const normalized = normalizeRelPath(relPath);
  const isTopLevel = !normalized.includes("/");
  if (isTopLevel && ["src", "source", "docs"].includes(name)) {
    return true;
  }

  return false;
}

function isIgnoredFileName(name) {
  const lower = String(name || "").toLowerCase();
  if (lower === ".gitignore") return true;
  if (lower === "package.json") return true;
  if (lower === "package-lock.json") return true;
  if (lower === "build.js") return true;
  if (lower === "build2.js") return true;
  if (lower === "simple-build.js") return true;
  if (lower === "tsconfig.json") return true;
  if (lower === "webpack.config.js") return true;
  if (lower === "wxt.config.ts") return true;
  if (lower === "web-ext.config.ts") return true;
  if (lower === ".env") return true;
  if (lower.endsWith(".md")) return true;
  if (lower.endsWith(".mdx")) return true;
  if (lower.endsWith(".ps1")) return true;
  if (lower.endsWith(".log")) return true;
  if (lower === "thumbs.db") return true;
  if (lower === ".ds_store") return true;
  return false;
}

function patchLogLevelInJsFile(text, logLevel) {
  if (!logLevel) return String(text);
  const level = String(logLevel);
  // Replace any literal LOG_LEVEL: "..." (or '...') occurrences.
  return String(text).replace(
    /(\bLOG_LEVEL\s*:\s*)(["'])([^"']*)(\2)/g,
    `$1$2${level}$2`,
  );
}

function copyTreeWithPatches({ srcRoot, destRoot, logLevel }) {
  const stack = [{ src: srcRoot, dest: destRoot }];
  while (stack.length) {
    const { src, dest } = stack.pop();
    fs.mkdirSync(dest, { recursive: true });
    const entries = fs.readdirSync(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      const relPath = normalizeRelPath(path.relative(srcRoot, srcPath));

      if (entry.isDirectory()) {
        if (isIgnoredDir({ name: entry.name, relPath })) continue;
        stack.push({ src: srcPath, dest: destPath });
        continue;
      }

      if (!entry.isFile()) continue;
      if (isIgnoredFileName(entry.name)) continue;

      if (entry.name.toLowerCase().endsWith(".js")) {
        // Patch LOG_LEVEL literals only in the staged output.
        const raw = fs.readFileSync(srcPath, "utf8");
        const next = patchLogLevelInJsFile(raw, logLevel);
        fs.writeFileSync(destPath, next, "utf8");
        continue;
      }

      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function powershell(script, { cwd } = {}) {
  execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
    cwd,
    stdio: "inherit",
  });
}

function escapePsString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function zipWithPowershell({ stageDir, zipPath }) {
  const ps = `
$ErrorActionPreference = 'Stop';
$stage = ${escapePsString(stageDir)};
$zip = ${escapePsString(zipPath)};
if (Test-Path $zip) { Remove-Item -Force $zip; }
Compress-Archive -Force -Path (Join-Path $stage '*') -DestinationPath $zip;
`;
  powershell(ps, { cwd: __dirname });
}

async function main() {
  const packageJson = readPackageJson();
  maybeRunBuild(packageJson);
  cleanReleaseDir();
  writeBuildInfo(packageJson);

  const desiredLevel = (process.env.SERP_BUILD_LOG_LEVEL || "error").toLowerCase();
  const doPatch = process.env.SERP_NO_BUILD_LOGLEVEL_PATCH !== "1";

  const zipPath = path.join(outputDir, zipFileName);
  const srcRoot = sourceDir === "."
    ? __dirname
    : path.join(__dirname, sourceDir);

  // Stage into temp to avoid mutating repo files and to avoid racing zip reads.
  const stageDir = path.join(os.tmpdir(), `${appName}-stage-${Date.now()}`);
  const stageAppDir = path.join(stageDir, appName);

  try {
    fs.mkdirSync(stageAppDir, { recursive: true });
    copyTreeWithPatches({
      srcRoot,
      destRoot: stageAppDir,
      logLevel: doPatch ? desiredLevel : null,
    });
    zipWithPowershell({ stageDir, zipPath });
    console.log(`Output: ${zipPath}`);
  } finally {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
