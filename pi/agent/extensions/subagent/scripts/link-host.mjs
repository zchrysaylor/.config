import { execFileSync } from "node:child_process";
import { access, lstat, mkdir, readFile, realpath, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOST_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

async function findHostNodeModules() {
  if (process.argv[2]) return resolve(process.argv[2]);

  // Prefer the active `pi` binary on PATH (handles pnpm shims & direct installs).
  try {
    const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
    if (piBin) {
      const shim = await readFile(piBin, "utf8").catch(() => "");
      const targetMatch = shim.match(/^# cmd-shim-target=(.+)$/m);
      const cliPath = targetMatch ? targetMatch[1].trim() : await realpath(piBin);
      const realCliPath = await realpath(cliPath);
      // .../node_modules/@earendil-works/pi-coding-agent/dist/...
      const pkgDir = resolve(dirname(realCliPath), "..", "..");
      const candidate = resolve(pkgDir, "..", "..");
      await access(join(candidate, "@earendil-works", "pi-coding-agent", "package.json"));
      return candidate;
    }
  } catch {
    // Fall through to managed install lookup.
  }

  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const install = process.env.PI_MANAGED_INSTALL_ROOT ?? join(agentDir, "install");
  const version = (await readFile(join(install, "current-version"), "utf8")).trim();
  return join(install, "releases", version, "node_modules");
}

try {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const hostModules = await findHostNodeModules();

  for (const pkg of HOST_PACKAGES) {
    const target = await realpath(join(hostModules, pkg));
    await access(join(target, "package.json"));
    const link = join(root, "node_modules", pkg);
    await mkdir(dirname(link), { recursive: true });
    const existing = await lstat(link).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing !== undefined) {
      const resolvedExisting = await realpath(link).catch(() => undefined);
      if (resolvedExisting !== target) {
        if (existing.isSymbolicLink()) {
          await unlink(link);
          await symlink(target, link, "dir");
        } else {
          console.error(`Remove the stale host copy first: ${link}`);
          process.exitCode = 1;
          break;
        }
      }
    } else {
      await symlink(target, link, "dir");
    }
    console.log(`${pkg}: ${target}`);
  }
} catch (error) {
  console.error(`Cannot link Pi host packages: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
