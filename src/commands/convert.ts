import { defineCommand } from "citty";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { detectAdapter, getAdapter } from "../adapters/registry.js";
import { ToolFilterError } from "../adapters/claude-code.js";
import type { Adapter } from "../adapters/types.js";
import { StreamInput } from "../parser/jsonl-stream.js";
import { renderToPdf } from "../render/pdf.js";
import { writeExport } from "./output.js";
import { ExitCode, fail } from "../utils/exit.js";
import { log, warnImportLoss } from "../utils/log.js";
import { redact } from "../utils/redact.js";
import { pickSession } from "../interactive/picker.js";
import { findCurrentSession } from "../discovery/sessions.js";

function parseExcludedTools(value: unknown): Set<string> | undefined {
  if (value === undefined) return undefined;
  const names = new Set<string>();
  for (const name of Array.isArray(value) ? value : [value]) {
    if (typeof name !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(name)) {
      fail(ExitCode.BadArgs, "Use one exact name per --exclude-tool. Use letters, digits, _ or - without a leading hyphen.");
    }
    names.add(name);
  }
  return names;
}

export const convertCommand = defineCommand({
  meta: {
    name: "convert",
    description: "Convert a JSONL conversation log to PDF.",
  },
  args: {
    file: {
      type: "positional",
      description:
        "Choose one input per run (a .jsonl file, stdin or --current). Omit all three for the Claude Code picker.",
      required: false,
    },
    stdin: {
      type: "boolean",
      description: "Read JSONL from stdin with - or --stdin. Skip sub-agent files.",
    },
    output: {
      type: "string",
      alias: "o",
      description: 'Specify one new PDF path or "-" for stdout. Existing files are preserved.',
    },
    subagents: {
      type: "boolean",
      default: true,
      description: "Skip sub-agent conversations.",
    },
    "subagents-mode": {
      type: "string",
      description: "How to render sub-agents: inline | appendix | none.",
    },
    compact: {
      type: "boolean",
      description: "Hide thinking blocks and trim long tool I/O.",
    },
    only: {
      type: "string",
      valueHint: "user|assistant",
      description: "Keep one speaker per transcript. Tool results follow assistant calls. Claude Code file or stdin only.",
    },
    "exclude-tool": {
      type: "string",
      valueHint: "name",
      description: "Omit calls and results by exact, case-sensitive name. Repeat for more tools. Claude Code file or stdin only.",
    },
    thinking: {
      type: "boolean",
      default: true,
      description: "Hide assistant thinking blocks.",
    },
    dark: {
      type: "boolean",
      description: "Dark theme.",
    },
    toc: {
      type: "boolean",
      description: "Add a linked table of contents, page numbers and PDF bookmarks for main turns and Codex messages.",
    },
    redact: {
      type: "boolean",
      description: "Redact common secrets (AWS, GitHub, Bearer, etc).",
    },
    agent: {
      type: "string",
      description: "Choose claude-code (auto-detected) or codex-exec (one captured --json turn, file or stdin, always masked).",
    },
    current: {
      type: "boolean",
      description:
        "Convert the current Claude Code session (the most recent .jsonl in this cwd's project dir).",
    },
  },
  async run({ args }) {
    let filePath: string | undefined =
      typeof args.file === "string" ? args.file : undefined;
    let defaultName: string | undefined;
    const doRedact = Boolean(args.redact);
    const display = (s: string) => doRedact ? redact(s) : s;
    const mode = args["subagents-mode"] ?? "inline";
    if (mode !== "none" && mode !== "inline" && mode !== "appendix") {
      fail(ExitCode.BadArgs, "Choose one --subagents-mode from inline, appendix or none.");
    }
    // citty parses --no-foo as foo=false. Exclude children before loading any files.
    let includeSubagents = args.subagents === true && mode !== "none";

    if (args.output !== undefined && (typeof args.output !== "string" || !args.output)) {
      fail(ExitCode.BadArgs, 'Specify one output path or "-" for stdout.');
    }

    // citty keeps all positionals in _ and returns arrays for repeated flags.
    if (Array.isArray(args.agent)) fail(ExitCode.BadArgs, "Pass --agent only once.");
    const inputCount = args._.length + Number(args.stdin === true) + Number(args.current === true);
    if (inputCount > 1 || Array.isArray(args.stdin) || Array.isArray(args.current)) {
      fail(ExitCode.BadArgs, "Choose stdin, a file or --current as the only input.");
    }
    const only = args.only;
    if (Array.isArray(only)) fail(ExitCode.BadArgs, "Pass --only once.");
    if (only !== undefined && only !== "user" && only !== "assistant") {
      fail(ExitCode.BadArgs, "Use --only user or --only assistant.");
    }
    const excludeTools = parseExcludedTools(args["exclude-tool"]);
    const filter = only ? "--only" : "--exclude-tool";
    if ((only || excludeTools) && (
      args.current === true || (!filePath && args.stdin !== true) ||
      (args.agent !== undefined && args.agent !== "claude-code")
    )) {
      fail(ExitCode.BadArgs, `Use ${filter} with one explicit Claude Code file or stdin (-).`);
    }
    const forced = args.agent ? getAdapter(args.agent) : null;
    if (forced?.id === "codex-exec") {
      if (args.current === true || (!filePath && args.stdin !== true)) {
        fail(ExitCode.BadArgs, "Provide one file or stdin (-) with --agent codex-exec.");
      }
      return convertCodexExec(forced, filePath, args.output, args.dark === true, args.toc === true);
    }
    if (args.current === true) {
      const cur = await findCurrentSession();
      if (!cur) {
        fail(
          ExitCode.FileNotFound,
          `No Claude Code session found for this cwd (${display(process.cwd())}). ` +
            `Run from inside a directory where a session has been recorded.`,
        );
      }
      filePath = cur.filePath;
      log.dim(`  → current session: ${display(cur.sessionId)}`);
    }

    const interactive = !filePath && !args.stdin;
    if (interactive) {
      if (args.output === "-") {
        fail(ExitCode.BadArgs, "Provide a file, stdin (-) or --current when writing a PDF to stdout.");
      }
      const picked = await pickSession({ includeSubagents, redact: doRedact });
      filePath = picked.session.filePath;
      includeSubagents = picked.includeSubagents;
      defaultName = sanitizeFilename(display(picked.session.title ?? picked.session.sessionId));
    }

    const input = filePath ? resolve(filePath) : new StreamInput(process.stdin);
    if (only && typeof input === "string") {
      const source = await stat(input).catch(() => undefined);
      if (!source?.isFile()) fail(ExitCode.FileNotFound, "Use --only with an existing Claude Code file or stdin (-).");
    } else if (typeof input === "string" && !existsSync(input)) {
      fail(ExitCode.FileNotFound, interactive ? "Selected session no longer exists." : `File not found: ${display(input)}`);
    }

    const adapter = args.agent ? forced : await detectAdapter(input);
    if (!adapter) {
      if (only) fail(ExitCode.ParseError, "No Claude Code messages recognized for --only. For a known Claude Code log, try --agent claude-code.");
      fail(
        ExitCode.ParseError,
        args.agent
          ? "Unknown adapter. Try --agent claude-code."
          : "No exportable turns recognized in the input prefix. Try --agent claude-code.",
      );
    }

    const compact = Boolean(args.compact);
    const includeThinking = args.thinking === true && !compact;

    const label = typeof input === "string" ? (only ? "file" : display(basename(input))) : "stdin";
    log.info(`Parsing ${interactive ? "selected session" : label} (${adapter.id})…`);
    const conv = await adapter.load(input, {
      includeSubagents,
      includeThinking,
      redact: doRedact,
      excludeTools,
      only,
    }).catch((error: unknown) => {
      if (error instanceof ToolFilterError) fail(ExitCode.ParseError, `Cannot apply ${filter}. ${error.message}`);
      if (only) fail(ExitCode.ParseError, "Could not read the --only input as Claude Code JSONL.");
      // Filesystem errors can contain the original path, including a masked ID.
      if (interactive) fail(ExitCode.ParseError, "Could not read the selected session.");
      throw error;
    });
    if (conv.importLoss) warnImportLoss(conv.importLoss);
    if (!conv.turns.length) {
      if (only) {
        fail(ExitCode.ParseError, `No ${only} content remains. Check --only and any other filters.`);
      }
      if (conv.toolFilter) {
        fail(ExitCode.ParseError, "All exportable content was excluded by filters. Try without --exclude-tool.");
      }
      if (conv.filteredThinking) {
        fail(ExitCode.ParseError, "All exportable content was excluded by filters. Try without --no-thinking or --compact.");
      }
      const note = includeSubagents ? "" : " Sub-agents were excluded by filters.";
      fail(ExitCode.ParseError, "No exportable turns found." + note);
    }
    if (excludeTools && !conv.toolFilter) log.warn("No tool calls matched --exclude-tool.");
    log.dim(`  → ${conv.turns.length} turns`);

    const render = (output: string) => renderToPdf(conv, {
      compact,
      includeThinking,
      subagentMode: includeSubagents ? mode : "none",
      dark: args.dark === true,
      toc: args.toc === true,
      output,
    });

    if (args.output === "-") {
      log.info("Rendering PDF → stdout");
      await render("-");
      return;
    }

    const title = defaultName ?? sanitizeFilename(conv.title ?? conv.id);
    log.info("Rendering PDF…");
    const out = await writeExport(args.output, title, render).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") {
        if (only) fail(ExitCode.BadArgs, "File already exists. Choose a new output path.");
        fail(ExitCode.BadArgs, `File already exists: ${display(args.output ?? title)}. Choose a new output path.`);
      }
      if (only) fail(ExitCode.Generic, "Could not write the PDF. Check the destination and permissions.");
      throw error;
    });
    // A generated filename can contain the first message. Keep it off stderr.
    log.success(args.output && !only ? `Wrote ${display(out)}` : "Wrote PDF.");
    process.stdout.write(`${await savedPath(out)}\n`);
  },
});

// Keep discovery, source-derived labels and filesystem diagnostics out of this export.
async function convertCodexExec(
  adapter: Adapter,
  file: string | undefined,
  output: string | undefined,
  dark: boolean,
  toc: boolean,
) {
  if (file) {
    const input = await stat(file).catch(() => undefined);
    if (!input?.isFile()) fail(ExitCode.FileNotFound, "Codex exec input must be an existing local file.");
  }
  const conv = await adapter.load(file ?? new StreamInput(process.stdin)).catch(() =>
    fail(ExitCode.ParseError, "Expected one successful codex exec --json turn with visible assistant messages."),
  );
  if (conv.importLoss) warnImportLoss(conv.importLoss);

  const render = (path: string) => renderToPdf(conv, {
    compact: false,
    includeThinking: false,
    subagentMode: "none",
    dark,
    toc,
    output: path,
  });
  try {
    if (output === "-") return await render("-");
    const out = await writeExport(output, conv.id, render);
    process.stdout.write(`${await savedPath(out)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      fail(ExitCode.BadArgs, "File already exists. Choose a new output path.");
    }
    fail(ExitCode.Generic, "Could not write the PDF. Check the destination and permissions.");
  }
}

async function savedPath(path: string): Promise<string> {
  // POSIX follows directory links before interpreting "..". resolve() does the reverse.
  const absolute = resolve(path);
  if (process.platform === "win32" || !path.includes("/../")) return absolute;

  try {
    const saved = await stat(path, { bigint: true });
    const matches = async (candidate: string) => {
      const file = await stat(candidate, { bigint: true }).catch(() => undefined);
      return file?.dev === saved.dev && file.ino === saved.ino;
    };
    if (await matches(absolute)) return absolute;
    // Older Bun versions also collapse ".." in realpath(). Check the result.
    const canonical = await realpath(path);
    if (canonical !== absolute && await matches(canonical)) return canonical;
  } catch {
    // A failed lookup must not turn a completed export into a write error.
  }
  return isAbsolute(path) ? path : `${process.cwd()}/${path}`;
}

function sanitizeFilename(s: string): string {
  return (
    s
      .replace(/[\x00-\x1f<>:"/\\|?*]/g, "")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 80) || "conversation"
  );
}

