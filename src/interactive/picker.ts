import { cancel, confirm, intro, isCancel, log, outro, password, select, text } from "@clack/prompts";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import pc from "picocolors";
import { listSessions, loadSessionTitles, type SessionSummary } from "../discovery/sessions.js";
import { ExitCode } from "../utils/exit.js";
import { redact } from "../utils/redact.js";

export interface PickResult {
  session: SessionSummary;
  includeSubagents: boolean;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

async function choose<T extends { label: string }>(message: string, choices: T[]): Promise<T> {
  // Pass only labels and positions to Clack. Masked IDs need not be unique.
  const options = choices.map(({ label }, value) => ({ label, value }));
  // Allow for wrapped labels, prompt headers and Clack's minimum of five choices.
  const rows = process.stdout.rows ?? 24;
  const columns = process.stdout.columns || 80;
  const lines = options.reduce((max, { label }) =>
    Math.max(max, Math.ceil((stripVTControlCharacters(label).length + 6) / columns)), 1);
  const index = await select<typeof options, number>({
    message, options, maxItems: Math.max(5, Math.floor((rows - 7) / lines)),
  });
  if (isCancel(index)) cancelled();
  return choices[index];
}

function formatRelative(d: Date): string {
  const diffMs = Date.now() - d.getTime();
  const m = Math.floor(diffMs / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  if (days < 30) return `${days}d ago`;
  return d.toISOString().slice(0, 10);
}

function cancelled(): never {
  cancel("Cancelled.");
  process.exit(ExitCode.Sigint);
}

function oneLine(value: string) {
  return stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

function sessionChoices(sessions: SessionSummary[], display: (value: string) => string) {
  const choices = sessions.map((session) => {
    const id = display(session.sessionId);
    const title = display(session.title ?? "");
    const masked = id !== session.sessionId;
    const fallback = masked ? id : id.slice(0, 8);
    const suffix = masked || id.length <= 12 ? id : "…" + id.slice(-8);
    const details = `  · ${formatRelative(session.modifiedAt)} · ${formatSize(session.sizeBytes)}`;
    const label = (title ? pc.bold(title) : pc.dim(fallback)) + pc.dim(details);
    return { session, title, id, suffix, label };
  });

  const groups = new Map<string, typeof choices>();
  for (const choice of choices) {
    const row = stripVTControlCharacters(choice.label);
    const group = groups.get(row) ?? [];
    group.push(choice);
    groups.set(row, group);
  }
  for (const group of groups.values()) {
    if (group.length === 1) continue;
    // Both truncated and redacted IDs can collide. Never reach for the raw ID.
    const collision = new Set(group.map((choice) => choice.suffix)).size !== group.length;
    group.forEach((choice, i) => {
      const suffix = collision ? `${choice.id} #${i + 1}` : choice.suffix;
      choice.label += pc.dim(` · ${suffix}`);
    });
  }
  return choices;
}

export async function pickSession(opts: { includeSubagents: boolean; redact: boolean }): Promise<PickResult> {
  intro(pc.bold(pc.cyan("jsonl-to-pdf")) + pc.dim(" — pick a session"));

  const display = (s: string) => opts.redact ? redact(oneLine(s)) : oneLine(s);
  const sessions = await listSessions();
  if (sessions.length === 0) {
    cancel("No Claude Code sessions found at ~/.claude/projects/.");
    process.exit(ExitCode.FileNotFound);
  }

  // Discovery is newest-first. Group by directory because decoding paths is lossy.
  const byProject = new Map<string, SessionSummary[]>();
  for (const s of sessions) {
    const list = byProject.get(s.projectDir) ?? [];
    list.push(s);
    byProject.set(s.projectDir, list);
  }

  const projectChoices = [...byProject.values()].map((sessions) => {
    const path = sessions[0].projectPath;
    const missing = existsSync(path) ? "" : " (missing)";
    return { sessions, label: pc.cyan(display(path)) + pc.dim(`${missing}  (${sessions.length})`) };
  });
  const project = await choose("Project", projectChoices);
  await loadSessionTitles(project.sessions, opts.redact);
  const choices = sessionChoices(project.sessions, display);
  let matches: typeof choices;
  do {
    // A normal text prompt echoes every keystroke, even on cancellation.
    const message = "Filter by title or ID (Enter for all)";
    const input = opts.redact
      ? await password({ message })
      : await text({ message, placeholder: "All sessions", defaultValue: "" });
    if (isCancel(input)) cancelled();
    const query = input.trim().toLowerCase();
    matches = choices.filter(({ title, id }) =>
      title.toLowerCase().includes(query) || id.toLowerCase().includes(query));
    if (!matches.length) log.warn("No matches. Try another filter.");
  } while (!matches.length);

  const { session } = await choose("Session", matches);

  const sub = opts.includeSubagents && await confirm({
    message: "Include sub-agent conversations?",
    initialValue: true,
  });
  if (isCancel(sub)) cancelled();

  outro(pc.green("✓ ") + "preparing PDF…");
  return { session, includeSubagents: sub === true };
}
