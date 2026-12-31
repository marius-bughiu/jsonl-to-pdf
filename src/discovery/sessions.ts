import { readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { ClaudeTitle, type ClaudeLine } from "../adapters/claude-code.js";
import { readJsonlLines } from "../parser/jsonl-stream.js";
import { redact } from "../utils/redact.js";
import { utcDay } from "./modified.js";
import {
  claudeProjectsRoot,
  decodeProjectDir,
  encodeProjectDir,
  isReadableDir,
} from "./paths.js";

export interface SessionSummary {
  sessionId: string;
  projectDir: string;        // encoded directory name (e.g. C--S-jsonl-to-pdf)
  projectPath: string;       // decoded absolute path
  filePath: string;          // absolute path to .jsonl
  sizeBytes: number;
  modifiedAt: Date;
  title?: string;
}

async function scanTitle(filePath: string) {
  const title = new ClaudeTitle();
  for await (const { value } of readJsonlLines<ClaudeLine>(filePath)) {
    if (value !== null) title.observe(value);
  }
  return title;
}

export async function deriveTitle(filePath: string, redactTitles = false) {
  const title = await scanTitle(filePath);
  const first = title.firstUserMessage;
  return {
    title: title.resolve(redactTitles),
    firstUserMessage: redactTitles && first ? redact(first) : first,
  };
}

export async function listSessions(opts?: {
  root?: string;
  modifiedDay?: string;
  withTitles?: boolean;
  redactTitles?: boolean;
}): Promise<SessionSummary[]> {
  const root = opts?.root ?? claudeProjectsRoot();
  if (!existsSync(root)) return [];
  const projectDirs = await readdir(root);
  const out: SessionSummary[] = [];
  for (const dir of projectDirs) {
    const projAbs = join(root, dir);
    if (!isReadableDir(projAbs)) continue;
    let entries: string[];
    try {
      entries = await readdir(projAbs);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".jsonl")) continue;
      const filePath = join(projAbs, entry);
      let s;
      try {
        s = await stat(filePath);
      } catch {
        continue;
      }
      if (!s.isFile()) continue;
      if (opts?.modifiedDay && utcDay(s.mtime) !== opts.modifiedDay) continue;
      const summary: SessionSummary = {
        sessionId: basename(entry, ".jsonl"),
        projectDir: dir,
        projectPath: decodeProjectDir(dir),
        filePath,
        sizeBytes: s.size,
        modifiedAt: s.mtime,
      };
      out.push(summary);
    }
  }
  out.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  if (opts?.withTitles) {
    await loadSessionTitles(out, opts.redactTitles);
  }
  return out;
}

const TITLE_CONCURRENCY = 8;

/** Enrich only the supplied summaries, preserving their metadata order. */
export async function loadSessionTitles(sessions: SessionSummary[], redactTitles = false) {
  for (let i = 0; i < sessions.length; i += TITLE_CONCURRENCY) {
    const batch = sessions.slice(i, i + TITLE_CONCURRENCY);
    await Promise.all(batch.map(async (session) => {
      try {
        const title = (await scanTitle(session.filePath)).resolve(redactTitles);
        // A short slice can otherwise keep a multi-megabyte JSONL line alive.
        session.title = title && Buffer.from(title, "utf16le").toString("utf16le");
      } catch {
        // Keep the ID fallback when a file disappears or cannot be read.
      }
    }));
  }
}

/**
 * Find the JSONL for the *current* Claude Code session.
 *
 * Claude Code stores sessions at `~/.claude/projects/<encoded-cwd>/<id>.jsonl`
 * and is actively writing to the active session, so the most-recently-modified
 * `.jsonl` in the project directory is a reliable proxy when no session id is
 * exposed in the environment.
 */
export async function findCurrentSession(opts?: {
  cwd?: string;
  root?: string;
}): Promise<SessionSummary | null> {
  const cwd = opts?.cwd ?? process.cwd();
  const root = opts?.root ?? claudeProjectsRoot();
  const encoded = encodeProjectDir(cwd);
  const projDir = join(root, encoded);
  if (!isReadableDir(projDir)) return null;
  let entries: string[];
  try {
    entries = await readdir(projDir);
  } catch {
    return null;
  }
  let best: SessionSummary | null = null;
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const filePath = join(projDir, entry);
    let s;
    try {
      s = await stat(filePath);
    } catch {
      continue;
    }
    if (!s.isFile()) continue;
    const summary: SessionSummary = {
      sessionId: basename(entry, ".jsonl"),
      projectDir: encoded,
      projectPath: cwd,
      filePath,
      sizeBytes: s.size,
      modifiedAt: s.mtime,
    };
    if (!best || summary.modifiedAt > best.modifiedAt) best = summary;
  }
  return best;
}
