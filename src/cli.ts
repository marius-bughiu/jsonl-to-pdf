#!/usr/bin/env node
import { defineCommand, runCommand, runMain, type ArgsDef } from "citty";
import { convertCommand } from "./commands/convert.js";
import { listCommand } from "./commands/list.js";
import { reviewCommand } from "./commands/review.js";
import { fontLicenses } from "./render/fonts.js";
import { ExitCode, fail } from "./utils/exit.js";
import { log } from "./utils/log.js";

const subCommands = { convert: convertCommand, review: reviewCommand, list: listCommand };
const helpFlags = ["--help", "-h"];
const versionFlags = ["--version", "-v"];

// If the first argument doesn't name a known subcommand or global flag, default
// to `convert` so `jsonl-to-pdf <file>` and `jsonl-to-pdf` (no args) both work
// without colliding with citty's subcommand routing.
const rootArgs = new Set([...Object.keys(subCommands), ...helpFlags, ...versionFlags]);
const argv = process.argv.slice(2);
const showLicenses = argv.length === 1 && argv[0] === "--font-licenses";
if (argv.length === 0 || !rootArgs.has(argv[0])) {
  argv.unshift("convert");
}

// citty treats a standalone dash as a flag. Keep literal paths after "--".
for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
  if ((argv[i] === "-o" || argv[i] === "--output") && argv[i + 1] === "-") {
    argv.splice(i, 2, "--output=-");
  } else if (argv[0] === "convert" && argv[i] === "-") {
    argv[i] = "--stdin";
  }
}

const version = "1.0.3";
const main = defineCommand({
  meta: {
    name: "jsonl-to-pdf",
    version,
    description:
      "Turn AI coding-agent sessions (Claude Code today, more soon) into shareable PDFs. Run --font-licenses for font notices.",
  },
  subCommands,
});

process.on("SIGINT", () => {
  process.stderr.write("\nInterrupted.\n");
  process.exit(ExitCode.Sigint);
});

function optionTypes(definitions: ArgsDef) {
  const options = new Map<string, ArgsDef[string]["type"]>();
  for (const [key, def] of Object.entries(definitions)) {
    if (def.type === "positional") continue;
    options.set(`--${key}`, def.type);
    if (def.type === "boolean") options.set(`--no-${key}`, def.type);
    if ("alias" in def && def.alias) {
      for (const alias of [def.alias].flat()) options.set(`-${alias}`, def.type);
    }
  }
  return options;
}

async function run() {
  if (showLicenses) {
    process.stdout.write(fontLicenses());
    return;
  }
  const end = argv.indexOf("--");
  const before = end === -1 ? argv : argv.slice(0, end);
  const command = before.find((arg) => !arg.startsWith("-"));
  const name = command === "list" || command === "review" ? command : "convert";
  const { args } = subCommands[name];
  const definitions = typeof args === "function" ? args() : args;
  const options = optionTypes((await definitions) ?? {});
  let outputCount = 0;
  let tocSeen = false;
  for (const [i, arg] of before.entries()) {
    if (!arg.startsWith("-") || rootArgs.has(arg)) continue;
    // citty treats everything after --no- (including any '=') as the name.
    const key = arg.startsWith("--no-") ? arg : arg.split("=", 1)[0];
    const type = options.get(key);
    if (!type) {
      fail(ExitCode.BadArgs, `Unknown option. Run jsonl-to-pdf ${name} --help for supported options.`);
    }
    // Repeated booleans can become arrays or silently override each other.
    if (key === "--toc" || key === "--no-toc") {
      if (tocSeen) fail(ExitCode.BadArgs, "Pass --toc only once.");
      tocSeen = true;
    }
    // citty can silently pick one value when both output aliases are used.
    if (key === "-o" || key === "--output") {
      outputCount++;
      if (name === "review" && outputCount > 1) fail(ExitCode.BadArgs, "Specify exactly one review output path.");
    }
    const inline = arg.includes("=");
    // Do not let a missing output path send a private export to another file.
    if (type === "string" && (inline ? arg.length === key.length + 1 : !before[i + 1] || before[i + 1].startsWith("-"))) {
      fail(ExitCode.BadArgs, `Missing option value. Run jsonl-to-pdf ${name} --help for supported options.`);
    }
    if (type === "boolean" && inline && !["true", "false"].includes(arg.slice(key.length + 1))) {
      fail(ExitCode.BadArgs, "Expected true or false for a boolean option.");
    }
  }

  // runMain scans even positional arguments after "--" for help.
  if (helpFlags.some((flag) => before.includes(flag))) return runMain(main, { rawArgs: before });
  if (versionFlags.some((flag) => before.includes(flag))) {
    // The help renderer prefixes version output with "[log]" in CI.
    process.stdout.write(version + "\n");
    return;
  }
  // Keep convert help and version available even with conflicting arguments.
  if (outputCount > 1) fail(ExitCode.BadArgs, "Choose one output. Pass -o or --output only once.");
  // list has always ignored the tail after "--". Don't parse it as a day.
  await runCommand(main, { rawArgs: name === "list" ? before : argv });
}

run().catch((err: unknown) => {
  if (err instanceof Error) {
    if ("code" in err && err.code === "EARG") fail(ExitCode.BadArgs, err.message);
    log.error(err.message);
    if (process.env.DEBUG) process.stderr.write(`${err.stack}\n`);
  } else {
    log.error(String(err));
  }
  process.exit(ExitCode.Generic);
});
