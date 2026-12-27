import { defineCommand } from "citty";
import { stat } from "node:fs/promises";
import { claudeCodeAdapter } from "../adapters/claude-code.js";
import { renderToPdf } from "../render/pdf.js";
import { ExitCode, fail } from "../utils/exit.js";
import { log, warnImportLoss } from "../utils/log.js";
import { writeExport } from "./output.js";

export const reviewCommand = defineCommand({
  meta: {
    name: "review",
    description: "Create a text-only PDF excerpt of user and assistant messages.",
  },
  args: {
    file: {
      type: "positional",
      description: "One local Claude Code JSONL file. Child sessions are skipped.",
      required: true,
    },
    output: {
      type: "string",
      alias: "o",
      valueHint: "new.pdf",
      description: "New file only. Check the masked text and filename before sharing.",
      required: true,
    },
  },
  async run({ args }) {
    if (args._.length !== 1 || !args.file || args.file === "-") {
      fail(ExitCode.BadArgs, "Provide one local JSONL file for review.");
    }
    if (typeof args.output !== "string" || !args.output.trim() || args.output === "-") {
      fail(ExitCode.BadArgs, "Review requires a new output file. Use -o excerpt.pdf.");
    }

    // Keep source names and filesystem errors (which can include paths) out of diagnostics.
    const input = await stat(args.file).catch(() => undefined);
    if (!input?.isFile()) fail(ExitCode.FileNotFound, "Review input must be an existing local file.");
    const conv = await claudeCodeAdapter.load(args.file, { review: true }).catch(() =>
      fail(ExitCode.ParseError, "Could not read the review input as Claude Code JSONL."),
    );
    if (conv.importLoss) warnImportLoss(conv.importLoss);
    if (!conv.turns.length) {
      fail(ExitCode.ParseError, "No user or assistant text remains for review.");
    }

    await writeExport(args.output, conv.id, (output) => renderToPdf(conv, {
      compact: false,
      includeThinking: false,
      subagentMode: "none",
      dark: false,
      output,
    })).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") fail(ExitCode.BadArgs, "File already exists. Choose a new output path.");
      fail(ExitCode.Generic, "Could not write the review PDF. Check the destination and permissions.");
    });
    log.success("Wrote a text-only excerpt. Check the remaining text and filename before sharing.");
  },
});
