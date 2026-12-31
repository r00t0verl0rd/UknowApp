import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";

const names = process.platform === "win32"
  ? ["helium.exe", "thorium.exe"]
  : ["helium", "helium-browser", "helium-bin", "thorium", "thorium-browser"];
const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
const candidates = names.flatMap(name => dirs.map(dir => join(dir, name)));
if (process.platform === "darwin") {
  for (const app of ["Helium", "Thorium"]) {
    for (const root of ["/Applications", join(homedir(), "Applications")]) {
      candidates.push(join(root, app + ".app", "Contents", "MacOS", app));
    }
  }
}

const selected = process.env.HELIUM_PATH || process.env.THORIUM_PATH || process.env.CHROMIUM_PATH;
const browser = (selected ? [selected] : candidates).find(path => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
});
if (!browser) throw new Error("Set HELIUM_PATH or THORIUM_PATH to an executable browser file.");
process.env.CHROMIUM_PATH = resolve(browser);
