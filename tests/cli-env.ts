import { join } from "node:path";

// Each CLI child sees only this test's home and its synthetic projects.
export function cliEnv(dir: string) {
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
