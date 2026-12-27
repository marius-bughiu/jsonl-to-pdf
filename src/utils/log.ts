import pc from "picocolors";
import type { ImportLoss } from "../model/ir.js";

export const log = {
  info(msg: string) {
    process.stderr.write(`${pc.cyan("•")} ${msg}\n`);
  },
  success(msg: string) {
    process.stderr.write(`${pc.green("✓")} ${msg}\n`);
  },
  warn(msg: string) {
    process.stderr.write(`${pc.yellow("!")} ${msg}\n`);
  },
  error(msg: string) {
    process.stderr.write(`${pc.red("✗")} ${msg}\n`);
  },
  dim(msg: string) {
    process.stderr.write(`${pc.dim(msg)}\n`);
  },
};

export function warnImportLoss(loss: ImportLoss) {
  const { malformedLines, unsupportedBlocks, locations } = loss;
  const counts = [
    malformedLines && `${malformedLines} malformed line${malformedLines === 1 ? "" : "s"}`,
    unsupportedBlocks && `${unsupportedBlocks} unsupported block${unsupportedBlocks === 1 ? "" : "s"}`,
  ].filter(Boolean);
  const sample = malformedLines + unsupportedBlocks > locations.length ? "e.g. " : "";
  log.warn(`Incomplete import. Skipped ${counts.join(" and ")} (${sample}${locations.join(", ")}).`);
}
