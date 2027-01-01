import fs from "node:fs";
import path from "node:path";

/** Give tmux a real executable with the fixture's process name. Homebrew Node on
 * macOS loads libnode relative to the executable, even after a copy. */
export function renamedNode(home: string, name: string): string {
  const source = fs.realpathSync(process.execPath);
  const target = path.join(home, name);
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o755);
  if (process.platform === "darwin") {
    const library = `libnode.${process.versions.modules}.dylib`;
    const installed = path.resolve(path.dirname(source), "../lib", library);
    const local = path.join(home, library);
    if (fs.existsSync(installed) && !fs.existsSync(local)) fs.symlinkSync(installed, local);
  }
  return target;
}
