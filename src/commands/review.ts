import { defineCommand } from "citty";
import { stat } from "node:fs/promises";
import { claudeCodeAdapter } from "../adapters/claude-code.js";
import type { Turn } from "../model/ir.js";
import { renderToPdf } from "../render/pdf.js";
import { ExitCode, fail } from "../utils/exit.js";
import { log, warnImportLoss } from "../utils/log.js";
import { writeExport } from "./output.js";

function parseTurnRange(value: unknown) {
  if (value === undefined) return undefined;
  // citty returns an array for repeated options.
  if (typeof value !== "string") fail(ExitCode.BadArgs, "Pass --turns only once.");
  const match = /^([1-9]\d*)\.\.([1-9]\d*)$/.exec(value);
  if (!match) fail(ExitCode.BadArgs, "Use --turns A..B with positive whole numbers, for example 3..4.");
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    fail(ExitCode.BadArgs, "A --turns bound is too large.");
  }
  if (start > end) fail(ExitCode.BadArgs, "The --turns start must be at or before the end.");
  return { start, end };
}

// Positions always refer to the masked, visible dialogue across both roles.
export function selectReviewTurns(
  turns: Turn[],
  range?: { start: number; end: number },
  only?: "assistant" | "user",
) {
  const selected = range ? turns.slice(range.start - 1, range.end) : turns;
  return only ? selected.filter((turn) => turn.role === only) : selected;
}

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
    turns: {
      type: "string",
      valueHint: "A..B",
      description: "Inclusive range. Count visible messages of both roles from 1.",
    },
    only: {
      type: "string",
      valueHint: "assistant|user",
      description: "Keep one role after --turns. Omit for both.",
    },
    toc: {
      type: "boolean",
      description: "Linked table of contents, page numbers and PDF bookmarks. Turns restart at 1.",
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
    const range = parseTurnRange(args.turns);
    const only = args.only;
    if (Array.isArray(only)) fail(ExitCode.BadArgs, "Pass --only once.");
    if (only !== undefined && only !== "assistant" && only !== "user") {
      fail(ExitCode.BadArgs, "Use --only assistant or --only user.");
    }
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
    if (range && conv.turns.length) {
      if (conv.importLoss) fail(ExitCode.ParseError, "Cannot select --turns reliably after an incomplete import.");
      if (range.end > conv.turns.length) {
        fail(ExitCode.BadArgs, `--turns exceeds the visible message count (${conv.turns.length}).`);
      }
    }
    conv.turns = selectReviewTurns(conv.turns, range, only);
    if (!conv.turns.length) {
      fail(ExitCode.ParseError, `No ${only ?? "user or assistant"} text remains for review.`);
    }

    await writeExport(args.output, conv.id, (output) => renderToPdf(conv, {
      compact: false,
      includeThinking: false,
      subagentMode: "none",
      dark: false,
      toc: args.toc === true,
      output,
    })).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") fail(ExitCode.BadArgs, "File already exists. Choose a new output path.");
      fail(ExitCode.Generic, "Could not write the review PDF. Check the destination and permissions.");
    });
    log.success("Wrote a text-only excerpt. Check the remaining text and filename before sharing.");
  },
});
