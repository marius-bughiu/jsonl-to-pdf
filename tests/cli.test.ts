import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = promisify(execFile);

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-cli-test-"));
  await writeFile(
    join(dir, "session.jsonl"),
    JSON.stringify({
      type: "user",
      sessionId: "test",
      message: { role: "user", content: "hello" },
    }) + "\n",
  );
  return dir;
}

async function runCli(dir: string, ...args: string[]) {
  return run(process.execPath, ["--import", loader, cli, ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir },
    encoding: "buffer",
    timeout: 30000,
  });
}

for (const args of [
  ["convert", "session.jsonl", "--redcat", "-o", "out.pdf"],
  ["session.jsonl", "--redcat", "-o", "out.pdf"],
  ["list", "--titels"],
]) {
  test(`rejects unknown option before work (${args.join(" ")})`, async () => {
    const dir = await fixture();
    try {
      await assert.rejects(runCli(dir, ...args), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 2);
        assert.equal(error.stdout.length, 0);
        assert.match(error.stderr.toString(), /Unknown option/);
        assert.match(error.stderr.toString(), /--help/);
        return true;
      });
      assert.deepEqual((await readdir(dir)).sort(), ["session.jsonl"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("accepts documented negated booleans and output aliases", async () => {
  const dir = await fixture();
  try {
    const result = await runCli(dir, "convert", "session.jsonl", "--no-thinking", "-o", "-");
    assert.equal(result.stdout.subarray(0, 5).toString(), "%PDF-");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps command help available before discovery", async () => {
  const dir = await fixture();
  try {
    const result = await runCli(dir, "convert", "--help");
    assert.match(result.stdout.toString(), /Convert a JSONL conversation log/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
