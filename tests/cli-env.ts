import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

// Keep even an empty history outside the working directory checked for exports.
export async function cliDirectory(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "j2pdf-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, "work");
  await mkdir(dir);
  await mkdir(projectsDir(dir), { recursive: true });
  return dir;
}

export function projectsDir(dir: string) {
  return join(cliEnv(dir).CLAUDE_CONFIG_DIR, "projects");
}

// Each CLI child sees only this test's home and its synthetic projects.
export function cliEnv(cwd: string) {
  const dir = dirname(cwd);
  const config = join(dir, ".config");
  const data = join(dir, ".local", "share");
  return {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: join(dir, ".claude"),
    XDG_CONFIG_HOME: config,
    XDG_CONFIG_DIRS: config,
    XDG_DATA_HOME: data,
    XDG_DATA_DIRS: data,
    XDG_CACHE_HOME: join(dir, ".cache"),
    XDG_STATE_HOME: join(dir, ".local", "state"),
    XDG_RUNTIME_DIR: join(dir, ".runtime"),
  };
}
