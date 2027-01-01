import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { StreamInput } from "../src/parser/jsonl-stream.js";
import { claudeCodeAdapter } from "../src/adapters/claude-code.js";
import { detectAdapter, getAdapter } from "../src/adapters/registry.js";
import { selectReviewTurns } from "../src/commands/review.js";
import { deriveTitle, listSessions } from "../src/discovery/sessions.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "fixtures", "simple", "session.jsonl");

function execStream(...events: unknown[]) {
  const data = events.map((event) => JSON.stringify(event)).join("\r\n");
  return new StreamInput(Readable.from([Buffer.from(data)]));
}

const thread = { type: "thread.started", thread_id: "sample" };
const start = { type: "turn.started" };
const end = { type: "turn.completed" };
const completed = (id: unknown, text: unknown) =>
  ({ type: "item.completed", item: { type: "agent_message", id, text } });

test("codex-exec is explicit and preserves first completion order by original ID", async () => {
  const adapter = getAdapter("codex-exec");
  assert.ok(adapter);
  const first = completed("__proto__", "Green");
  const other = completed("other", "Green");
  const stream = execStream(thread, start, first, completed("b", "Blue"), first, other, end);
  assert.equal(await detectAdapter(stream), null);
  const conv = await adapter.load(stream);
  assert.equal(conv.importLoss, undefined);
  assert.deepEqual(conv.turns, [{
    messagePerBlock: true,
    role: "assistant", blocks: ["Green", "Blue", "Green"].map((text) => ({ kind: "text", text })),
  }]);
});

test("review selection keeps a normalized Codex turn whole and never invents a user", async () => {
  const adapter = getAdapter("codex-exec")!;
  const conv = await adapter.load(execStream(
    thread, start, completed("a", "Ready"),
    { type: "item.completed", item: { type: "reasoning", text: "HIDDEN" } },
    completed("b", "Bearer " + "Fictional".repeat(3)), end,
  ), { review: true });
  const range = { start: 1, end: 1 };
  assert.deepEqual(selectReviewTurns(conv.turns, range, "assistant"), [{
    messagePerBlock: true,
    role: "assistant", blocks: [{ kind: "text", text: "Ready" }, { kind: "text", text: "[redacted:bearer]" }],
  }]);
  assert.deepEqual(selectReviewTurns(conv.turns, range, "user"), []);
});

test("codex-exec counts each completion without a usable item type once", async () => {
  const adapter = getAdapter("codex-exec")!;
  const first = completed("a", "Ready");
  const untyped = { id: "b", text: "HIDDEN" };
  for (const item of [
    undefined, null, "HIDDEN", [untyped], untyped,
    ...["", " \t", null, 42, false, {}, ["agent_message"]].map((type) => ({ ...untyped, type })),
  ]) {
    const conv = await adapter.load(execStream(
      thread, start, first, { type: "item.completed", item }, first,
      { type: "item.started" }, { type: "item.updated", item: untyped },
      { type: "item.completed", item: { ...untyped, type: "command_execution" } },
      completed("b", "Ready"), end,
    ));
    assert.deepEqual(conv.importLoss, { malformedLines: 1, unsupportedBlocks: 0, locations: ["line 4"] });
    assert.deepEqual(conv.turns[0].blocks, [
      { kind: "text", text: "Ready" }, { kind: "text", text: "Ready" },
    ]);
  }
});

test("codex-exec requires exactly one successful turn and checks through EOF", async () => {
  const adapter = getAdapter("codex-exec")!;
  const msg = completed("a", "Orange");
  const run = [thread, start, msg, end];
  const error = { type: "error", message: "HIDDEN" };
  const failed = { type: "turn.failed", error };
  const token = (suffix: string) => completed("a", "Bearer FictionalExample" + suffix);
  for (const events of [
    [], [start, msg, end], [thread, msg, end], [thread, start, msg], [thread, start, end],
    [start, thread, msg, end], [thread, ...run], [thread, start, start, msg, end],
    [...run, end], [...run, start, msg, end], [...run, ...run], [msg, ...run], [...run, msg],
    [thread, start, msg, failed], [error, ...run], [...run, error], [...run, failed],
    [thread, start, token("One"), token("Two"), end],
    [thread, start, completed(null, "HIDDEN"), completed("b", " "), end],
    [thread, start, { type: "item.completed" }, end],
    [...run, { type: "item.completed" }],
    [thread, start, { type: "response_item", payload: msg }, msg, end],
    [...run, { type: "assistant", message: { role: "assistant", content: "HIDDEN" } }],
    [thread, start, { type: "item.completed", item: { type: "reasoning", text: "HIDDEN" } }, end],
  ]) {
    await assert.rejects(adapter.load(execStream(...events)), /Expected one successful/);
  }
});

test("claude-code adapter detects fixture", async () => {
  assert.equal(await claudeCodeAdapter.detect(fixturePath), true);
});

test("a complete Claude message must fit inside the byte probe", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "copied.log");
  const row = JSON.stringify({
    type: "assistant", sessionId: "demo", message: { role: "assistant", content: "Ș" },
  });
  const padded = " ".repeat(256 * 1024 - Buffer.byteLength(row) - 1) + row;
  await writeFile(file, padded + "\n");
  assert.equal(await claudeCodeAdapter.detect(file), true);
  // A cut just after the closing brace would look valid if parsed as EOF.
  await writeFile(file, " " + padded + "PRIVATE\n" + row);
  assert.equal(await claudeCodeAdapter.detect(file), false);
});

test("split CRLF and UTF-8 survive detection, including an unterminated final record", async () => {
  const row = JSON.stringify({
    type: "assistant", sessionId: "demo", message: { role: "assistant", content: "Ș" },
  });
  const bytes = Buffer.from("\r\n".repeat(79) + row);
  const input = new StreamInput(Readable.from(Array.from(bytes, (b) => Buffer.from([b]))));
  assert.equal(await claudeCodeAdapter.detect(input), true);
  const conv = await claudeCodeAdapter.load(input);
  assert.equal(conv.turns.length, 1);
  assert.deepEqual(conv.turns[0].blocks, [{ kind: "text", text: "Ș" }]);
});

test("claude-code adapter loads turns and metadata", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath);
  assert.equal(conv.agent, "claude-code");
  assert.equal(conv.title, "Test fixture conversation");
  assert.equal(conv.cwd, "C:\\test\\proj");
  assert.equal(conv.gitBranch, "main");
  assert.equal(conv.model, "claude-opus-4-7");
  assert.ok(conv.turns.length >= 4, `expected ≥4 turns, got ${conv.turns.length}`);
});

test("thinking blocks are included by default", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath);
  const hasReasoning = conv.turns.some((t) =>
    t.blocks.some((b) => b.kind === "reasoning"),
  );
  assert.equal(hasReasoning, true);
});

test("thinking blocks excluded when includeThinking=false", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath, {
    includeThinking: false,
  });
  const hasReasoning = conv.turns.some((t) =>
    t.blocks.some((b) => b.kind === "reasoning"),
  );
  assert.equal(hasReasoning, false);
});

test("tool_use becomes toolCall block", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath);
  const tc = conv.turns
    .flatMap((t) => t.blocks)
    .find((b) => b.kind === "toolCall" && b.name === "Bash");
  assert.ok(tc, "Bash toolCall block should exist");
});

test("tool_result becomes toolResult block", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath);
  const tr = conv.turns
    .flatMap((t) => t.blocks)
    .find((b) => b.kind === "toolResult");
  assert.ok(tr, "toolResult block should exist");
  if (tr.kind === "toolResult") {
    assert.match(tr.output, /file1\.ts/);
  }
});

test("user records group adjacent results separately from sibling images and text", async () => {
  const timestamp = "2026-03-05T05:00:02Z";
  const text = { type: "text", text: "Next question" };
  const result = { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "Quoted" }] };
  const image = { type: "image", source: { media_type: "image/png", data: "sample" } };
  const conv = await claudeCodeAdapter.load(execStream(
    { type: "user", uuid: "mixed", timestamp, message: { role: "user", content: [
      result, { type: "text", text: "  " }, result, image, text, result, image,
    ] } },
    { type: "user", message: { role: "user", content: "Separate message" } },
  ));
  assert.equal(conv.title, text.text);
  assert.deepEqual(conv.turns.map((t) => [t.role, ...t.blocks.map((b) => b.kind)]), [
    ["system", "toolResult", "toolResult"], ["user", "attachment", "text"],
    ["system", "toolResult"], ["user", "attachment"], ["user", "text"],
  ]);
  assert.ok(conv.turns.slice(0, 4).every((t) => t.uuid === "mixed" && t.timestamp === timestamp));
});

test("full imports require matching conversation records, regardless of wording", async () => {
  const prompt = { role: "user", content: [{ type: "text", text: "System header" }] };
  const reply = { role: "assistant", content: "Progress update" };
  const conv = await claudeCodeAdapter.load(execStream(
    { message: prompt },
    { type: "assistant", message: prompt },
    { type: "user", message: reply },
    { type: "progress", message: reply },
    { type: "assistant", isMeta: true, message: reply },
    { type: "user", isMeta: true, message: prompt },
    { type: "user", isMeta: false, message: prompt },
    { type: "assistant", message: reply },
  ));
  assert.equal(conv.title, "System header");
  assert.deepEqual(conv.turns.map((turn) => [turn.role, turn.blocks]), [
    ["user", [{ kind: "text", text: "System header" }]],
    ["assistant", [{ kind: "text", text: "Progress update" }]],
  ]);
  assert.equal(conv.importLoss, undefined);
});

test("automatic summaries keep their text without claiming identical user prompts", async () => {
  const text = "This session is being continued from a previous conversation that ran out of context.";
  const prompt = { type: "user", message: { role: "user", content: text } };
  const summary = { ...prompt, isCompactSummary: true };
  const conv = await claudeCodeAdapter.load(execStream(summary, prompt, { ...prompt, isCompactSummary: false }));
  assert.deepEqual(conv.turns.map((turn) => turn.role), ["automatic summary", "user", "user"]);
  for (const turn of conv.turns) assert.deepEqual(turn.blocks, [{ kind: "text", text }]);
  assert.equal(conv.title, text);

  for (const recap of [summary, { ...summary, isMeta: true }]) {
    const alone = await claudeCodeAdapter.load(execStream(recap));
    assert.equal(alone.title, "stdin");
    assert.deepEqual(alone.turns.map((turn) => turn.role), ["automatic summary"]);
  }
  const named = await claudeCodeAdapter.load(execStream(summary, prompt, { type: "ai-title", aiTitle: "Plan" }));
  assert.equal(named.title, "Plan");
});

test("tool exclusions match original names and IDs without retaining them in masked output", async () => {
  const first = "ghp_" + "A".repeat(26);
  const second = "ghp_" + "B".repeat(26);
  const stream = execStream(
    { type: "assistant", message: { role: "assistant", content: [
      { type: "tool_use", id: first, name: first, input: "omitted" },
      { type: "tool_use", id: second, name: second, input: "retained" },
    ] } },
    { type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: second, content: second },
      { type: "tool_result", tool_use_id: first, content: "omitted" },
    ] } },
  );
  const conv = await claudeCodeAdapter.load(stream, { redact: true, excludeTools: new Set([first]) });
  const mask = "[redacted:github-token]";
  assert.deepEqual(conv.turns.flatMap((turn) => turn.blocks), [
    { kind: "toolCall", id: mask, name: mask, input: "retained" },
    { kind: "toolResult", toolCallId: mask, output: mask, isError: false },
  ]);
  assert.doesNotMatch(JSON.stringify(conv), /ghp_|omitted/);
});

test("sub-agent is inlined at the Task tool_use", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath);
  // Find the assistant turn that has the Task call AND a subagent block.
  const turn = conv.turns.find((t) => {
    const names = t.blocks.map((b) => b.kind);
    return names.includes("toolCall") && names.includes("subagent");
  });
  assert.ok(turn, "assistant turn should contain both toolCall and subagent blocks");
  const sub = turn.blocks.find((b) => b.kind === "subagent");
  if (sub && sub.kind === "subagent") {
    assert.equal(sub.agentType, "Explore");
    assert.ok(sub.conversation.turns.length >= 1);
  }
});

test("sub-agents excluded when includeSubagents=false", async () => {
  const conv = await claudeCodeAdapter.load(fixturePath, {
    includeSubagents: false,
  });
  const sub = conv.turns
    .flatMap((t) => t.blocks)
    .find((b) => b.kind === "subagent");
  assert.equal(sub, undefined);
});

test("redaction links each child by its original description and preserves colliding keys", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sub = join(dir, "parent", "subagents");
  await mkdir(sub, { recursive: true });
  const markers = ["One", "Two"].map((id) => "ghp_" + ("Synthetic" + id).repeat(2));
  const calls = [];
  for (const [i, marker] of markers.entries()) {
    const description = "Inspect " + marker;
    await writeFile(join(sub, i + ".meta.json"), JSON.stringify({ agentType: marker, description }));
    await writeFile(join(sub, i + ".jsonl"), JSON.stringify({
      type: "user", message: { role: "user", content: `Child ${i} ${marker}` },
    }));
    calls.push({ type: "tool_use", name: "Task", id: marker,
      input: { description, [markers[0]]: "one", [markers[1]]: "two" } });
  }
  const path = join(dir, "parent.jsonl");
  await writeFile(path, JSON.stringify({
    type: "assistant", message: { role: "assistant", content: calls },
  }));
  const { turns } = await claudeCodeAdapter.load(path, { redact: true });
  assert.equal(turns.length, 1);
  const blocks = turns[0].blocks;
  assert.deepEqual(blocks.map((b) => b.kind), ["toolCall", "subagent", "toolCall", "subagent"]);
  assert.doesNotMatch(JSON.stringify(turns), /ghp_/);
  const call = blocks[0];
  assert.ok(call.kind === "toolCall");
  assert.deepEqual(Object.values(call.input as object), ["Inspect [redacted:github-token]", "one", "two"]);
  for (const i of [0, 1]) {
    const child = blocks[i * 2 + 1];
    assert.ok(child.kind === "subagent");
    assert.equal(child.conversation.title, `Child ${i} [redacted:github-token]`);
  }
});

test("discovery and export use the last nonblank title through EOF, ignoring damaged records", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-titles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "stable-id.jsonl");
  const title = (aiTitle: unknown) => JSON.stringify({ type: "ai-title", aiTitle });
  const token = "ghp_" + "Synthetic".repeat(4);
  const latest = "Report " + token;
  await writeFile(path, [
    title("Draft"), title("Update"), '{"type":"user","message":{"role":"user","content":"Prompt"}}',
    ('{"type":"progress","data":"' + "x".repeat(1024) + '"}\n').repeat(400),
    title(latest), title(""), title(" \t\n"), title(null), title(42), title(["Invalid"]),
    '{"type":"progress","aiTitle":"Nested"}', '{"type":"ai-title","aiTitle":"Partial"',
  ].join("\n"));
  for (const redact of [false, true]) {
    const expected = redact ? "Report [redacted:github-token]" : latest;
    const conv = await claudeCodeAdapter.load(path, { redact });
    assert.equal(conv.title, expected);
    assert.equal((await deriveTitle(path, redact)).title, expected);
    assert.equal(conv.importLoss?.malformedLines, 1);
  }
});

test("title fallback uses the first nonblank main user text and keeps summaries small", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "j2pdf-titles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "demo");
  await mkdir(project);
  const path = join(project, "stable-id.jsonl");
  const text = "Start " + "x".repeat(1024 * 512);
  const records = [
    { type: "ai-title", aiTitle: " \n " },
    { type: "user", isSidechain: true, message: { role: "user", content: "Child" } },
    { type: "user", isCompactSummary: true, message: { role: "user", content: "Recap" } },
    { type: "user", message: { role: "user", content: [
      null, { type: "text", text: " " }, { type: "tool_result", content: "Tool" },
      { type: "text", text }, { type: "text", text: "Other" },
    ] } },
    { type: "user", message: { role: "user", content: "Later" } },
  ];
  await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n"));
  const [session] = await listSessions({ root, withTitles: true });
  assert.equal((await deriveTitle(path)).firstUserMessage, text);
  assert.equal(session.title, text.slice(0, 99) + "…");
  assert.equal(session.title, (await claudeCodeAdapter.load(path)).title);
  assert.equal(session.sessionId, "stable-id");
  assert.ok(JSON.stringify(session).length < 2048);
});

test("redaction happens before shortening picker titles, fallback titles and attachment text", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "j2pdf-titles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = "ghp_" + "SyntheticMarker".repeat(4);
  const path = join(dir, marker + ".jsonl");
  const message = { role: "user", content: "x ".repeat(35) + marker };
  await writeFile(path, [
    { type: "user", uuid: marker, message },
    { type: "permission-mode", permissionMode: marker },
    { type: "attachment", attachment: { type: marker, content: "x ".repeat(95) + marker } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  const picker = await deriveTitle(path, true);
  const conv = await claudeCodeAdapter.load(path, { redact: true });
  assert.equal(picker.title, conv.title);
  assert.match(conv.title!, /\[redacted:github-token\]/);
  assert.doesNotMatch(JSON.stringify([conv, picker]), /ghp_/);
  assert.equal((await deriveTitle(path)).firstUserMessage, message.content);
});

test("tool exclusions keep independent pairs in a stream with mixed session and agent IDs", async () => {
  const call = (id: string, name: string) => ({
    sessionId: id, agentId: id, type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name }] },
  });
  const result = (id: string) => ({
    sessionId: id, agentId: id, type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: id }] },
  });
  const stream = execStream(
    { ...call("b", "Read"), type: "progress" },
    call("a", "Bash"), call("b", "Read"), result("b"), result("a"),
    { ...result("unmatched"), type: "system" },
  );
  const conv = await claudeCodeAdapter.load(stream, { excludeTools: new Set(["Bash"]) });
  assert.deepEqual(conv.turns.flatMap((t) => t.blocks), [
    { kind: "toolCall", id: "b", name: "Read", input: undefined },
    { kind: "toolResult", toolCallId: "b", output: "b", isError: false },
  ]);
});
