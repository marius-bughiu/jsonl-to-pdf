import { defineCommand } from "citty";
import pc from "picocolors";
import { formatModifiedAt, isUtcDay } from "../discovery/modified.js";
import { listSessions } from "../discovery/sessions.js";
import { ExitCode, fail } from "../utils/exit.js";

export const listCommand = defineCommand({
  meta: {
    name: "list",
    description: "List Claude Code sessions discovered on this machine.",
  },
  args: {
    day: {
      type: "positional",
      required: false,
      description: "Filter by the file's UTC modification date (YYYY-MM-DD).",
    },
    json: {
      type: "boolean",
      description: "Output JSON instead of a table.",
    },
    titles: {
      type: "boolean",
      description: "Read each matching file to derive a title (slower).",
    },
  },
  async run({ args }) {
    const { day } = args;
    if (args._.length > 1 || (day !== undefined && !isUtcDay(day))) {
      fail(ExitCode.BadArgs, "Pass at most one valid UTC date (YYYY-MM-DD). Run jsonl-to-pdf list --help for usage.");
    }
    const sessions = await listSessions({ modifiedDay: day, withTitles: args.titles === true });
    if (args.json) {
      process.stdout.write(
        JSON.stringify(
          sessions.map((s) => ({
            sessionId: s.sessionId,
            projectPath: s.projectPath,
            filePath: s.filePath,
            sizeBytes: s.sizeBytes,
            modifiedAt: s.modifiedAt.toISOString(),
            title: s.title,
          })),
          null,
          2,
        ) + "\n",
      );
      return;
    }
    if (sessions.length === 0) {
      process.stderr.write(day ? `No sessions modified on ${day} UTC.\n` : "No sessions found.\n");
      return;
    }
    let lastProject: string | null = null;
    for (const s of sessions) {
      if (s.projectPath !== lastProject) {
        process.stdout.write(`\n${pc.cyan(pc.bold(s.projectPath))}\n`);
        lastProject = s.projectPath;
      }
      const size =
        s.sizeBytes < 1024 * 1024
          ? `${(s.sizeBytes / 1024).toFixed(0)}KB`
          : `${(s.sizeBytes / 1024 / 1024).toFixed(1)}MB`;
      const date = formatModifiedAt(s.modifiedAt);
      const title = s.title ?? pc.dim(s.sessionId.slice(0, 8));
      process.stdout.write(
        `  ${pc.dim(date)}  ${pc.dim(size.padStart(6))}  ${title}\n`,
      );
    }
  },
});
