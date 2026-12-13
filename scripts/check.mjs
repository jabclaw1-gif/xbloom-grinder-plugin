import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const dir = "xbloom-grinder.reaplugin";
const manifest = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
const required = ["id", "name", "version", "apiVersion", "permissions"];
const missing = required.filter((key) => manifest[key] === undefined);
if (missing.length) throw new Error(`manifest.json is missing: ${missing.join(", ")}`);
if (manifest.id !== dir) throw new Error(`manifest id ${manifest.id} must equal folder name ${dir}`);
if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error(`version ${manifest.version} is not X.Y.Z`);
execFileSync(process.execPath, ["--check", `${dir}/plugin.js`], { stdio: "inherit" });
console.log(`${manifest.id} ${manifest.version} OK`);
