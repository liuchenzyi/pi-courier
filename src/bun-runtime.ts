/**
 * Bun runtime compatibility for the upstream pi RpcClient.
 *
 * RpcClient hardcodes spawn("node", [cliPath, ...]) even when the bridge itself
 * runs under Bun. When no Node is installed (the normal Bun-only deployment),
 * that spawn fails. We expose the running Bun binary as `node` in a per-version
 * temp directory and prepend it to the child PATH; Bun changes its Node-compat
 * behaviour based on argv[0], so a symlink/copy/hardlink named node works.
 *
 * Kept separate from pi-rpc.ts so the path logic is unit-testable without
 * importing the agent package.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "./logger.js";

const SHIM_DIRNAME = "node";

/** Directory holding a `node` shim for the running Bun, or undefined when not
 *  running under Bun / creation fails. */
export function bunNodeShimDir(): string | undefined {
  const bunVersion = process.versions.bun;
  if (!bunVersion) return undefined;
  const bin = process.execPath;
  const key = createHash("sha256").update(`${bin}\0${bunVersion}`).digest("hex").slice(0, 16);
  const dir = path.join(os.tmpdir(), "pi-courier-bun-shim", key);
  const target = path.join(dir, SHIM_DIRNAME);
  if (fs.existsSync(target)) return dir;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform === "win32") {
      try {
        fs.linkSync(bin, target);
      } catch {
        fs.copyFileSync(bin, target);
      }
    } else {
      fs.symlinkSync(bin, target);
    }
  } catch (err) {
    if (!fs.existsSync(target)) {
      logger.warn(`[runtime] failed to create bun->node shim: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
  return dir;
}

/** PATH override prepending the bun->node shim; undefined outside Bun. */
export function bunNodeShimEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const dir = bunNodeShimDir();
  if (!dir) return undefined;
  const basePath = baseEnv.PATH ?? baseEnv.Path ?? process.env.PATH ?? process.env.Path ?? "";
  const value = basePath ? `${dir}${path.delimiter}${basePath}` : dir;
  return process.platform === "win32" ? { PATH: value, Path: value } : { PATH: value };
}
