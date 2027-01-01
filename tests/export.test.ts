import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { link, mkdir, readFile, readdir, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { writeExport } from "../src/commands/output.js";
import { encodeProjectDir } from "../src/discovery/paths.js";
import { makeTheme } from "../src/render/theme.js";
import { cliDirectory, cliEnv, projectsDir } from "./cli-env.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const run = promisify(execFile);
const wrapLegend = "A bent arrow means the previous line of code continues here.";

async function fixture(t: TestContext) {
  const dir = await cliDirectory(t);
  for (const id of ["first", "second"]) {
    await writeFile(join(dir, id + ".jsonl"), [
      { type: "ai-title", aiTitle: "Same title" },
      { type: "user", sessionId: id, message: { role: "user", content: id } },
    ].map((line) => JSON.stringify(line)).join("\n"));
  }
  const convert = (...args: string[]) => run(process.execPath, ["--import", loader, cli, ...args], {
    cwd: dir,
    env: cliEnv(dir),
    encoding: "buffer",
    timeout: 30000,
  });
  return { dir, convert };
}

function assertPdf(bytes: Buffer) {
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  assert.match(bytes.subarray(-16).toString(), /%%EOF\s*$/);
}

function pdfObject(raw: string, id: string) {
  const start = raw.indexOf(`\n${id} 0 obj\n`);
  assert.ok(start >= 0);
  return raw.slice(start, raw.indexOf("\nendobj", start));
}

// Follow PDFKit's page streams (not images or document properties). Each
// embedded font maps its own subset IDs to UTF-16BE through a ToUnicode CMap.
function pageLayout(pdf: Buffer) {
  assertPdf(pdf);
  const raw = pdf.toString("latin1");
  function stream(id: string) {
    const data = pdfObject(raw, id).match(/\nstream\n([\s\S]*?)\nendstream/);
    assert.ok(data);
    return inflateSync(Buffer.from(data[1], "latin1")).toString();
  }

  const fonts = new Map<string, { face: string; glyphs: string[] }>();
  for (const [, name, id] of raw.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const font = pdfObject(raw, id);
    const face = font.match(/\/BaseFont \/[A-Z]+\+([^\s]+)/);
    assert.ok(face);
    const ref = font.match(/\/ToUnicode (\d+) 0 R/);
    assert.ok(ref);
    const ranges = stream(ref[1]).matchAll(/<\w+> <\w+> \[(.*?)\]/g);
    const glyphs = Array.from(ranges).flatMap(([, range]) =>
      Array.from(range.matchAll(/<([\da-f ]+)>/gi), ([, hex]) =>
        Buffer.from(hex.replaceAll(" ", ""), "hex").swap16().toString("utf16le")));
    fonts.set(name, { face: face[1], glyphs });
  }

  const pages = Array.from(raw.matchAll(/\/Contents (\d+) 0 R/g));
  assert.ok(pages.length);
  return pages.map(([, id]) => {
    const content = stream(id);
    const runs = content.matchAll(/(?: ([-\d.]+) ([-\d.]+) Tm\s+)?\/(F\d+) [\d.]+ Tf([\s\S]*?)ET/g);
    const lines = Array.from(runs, ([, x, y, name, line]) => {
      const font = fonts.get(name);
      assert.ok(font);
      // Kerning can split one line across many hex strings.
      const text = Array.from(line.matchAll(/<([\da-f]+)>/gi), ([, hex]) =>
        hex.replace(/[\da-f]{4}/gi, (code) => {
          const value = font.glyphs[parseInt(code, 16)];
          assert.ok(value && value !== "\0", "unmapped glyph");
          return value;
        })).join("");
      return { text, font: font.face, x: Number(x), y: Number(y) };
    });
    // PDFKit draws an image with a vertically flipped matrix in top-down page coordinates.
    const draws = content.matchAll(/^([\d.]+) 0 0 -([\d.]+) ([-\d.]+) ([-\d.]+) cm\s+\/I\d+ Do/gm);
    const images = Array.from(draws, ([, w, h, x, bottom]) => ({
      x: Number(x), top: Number(bottom) - Number(h), width: Number(w), height: Number(h),
    }));
    // In the text/Task fixtures the only 2 pt rectangles are sub-agent guides.
    const guides = Array.from(content.matchAll(/^[-\d.]+ ([-\d.]+) 2 ([-\d.]+) re$/gm), ([, top, h]) => ({
      top: Number(top), bottom: Number(top) + Number(h),
    }));
    // The bent arrow is a stroked path translated into the code box's left padding.
    const arrows = Array.from(content.matchAll(/^1 0 0 1 ([\d.]+) ([\d.]+) cm\n0 -4 m\n0 0 l\n6 0 l\n[^Q]*?\nS$/gm),
      ([, x, y]) => ({ x: Number(x), y: Number(y) }));
    return { lines, images, guides, arrows };
  });
}

function positionedLines(pdf: Buffer) {
  return pageLayout(pdf).flatMap((page) => page.lines);
}

function pageLines(pdf: Buffer) {
  return positionedLines(pdf).map((line) => line.text);
}

function pageText(pdf: Buffer) {
  return pageLines(pdf).join("");
}

// Follow the catalog's outline links in viewer order, independent of the order
// in which PDFKit happens to write the objects.
function checkBookmarks(raw: string, firstPage: string, labels: string[], messages: string[]) {
  function follow(from: string, key: string) {
    const ref = from.match(new RegExp(`/${key} (\\d+) 0 R`));
    assert.ok(ref, `missing /${key} reference`);
    return pdfObject(raw, ref[1]);
  }
  const catalog = follow(raw, "Root");
  const index = follow(follow(catalog, "Outlines"), "First");
  assert.match(index, /\/Title \(Table of contents\)/);
  assert.ok(index.includes(`/Dest [${firstPage} 0 R /Fit]`));
  assert.doesNotMatch(index, /\/Next /);
  function checkItems(parent: string, titles: string[], children: string[] = []) {
    assert.equal(Number(parent.match(/\/Count (\d+)/)?.[1]), titles.length + children.length, "visible bookmarks");
    let item = parent;
    for (const [i, label] of titles.entries()) {
      item = follow(item, i === 0 ? "First" : "Next");
      assert.equal(item.match(/\/Title \(([^()]*)\)/)?.[1], label);
      assert.equal(item.match(/\/Dest \(([^()]*)\)/)?.[1], label);
      if (children.length) checkItems(item, children);
      else assert.doesNotMatch(item, /\/First /);
    }
    assert.doesNotMatch(item, /\/Next /);
    assert.equal(follow(parent, "Last"), item);
  }
  checkItems(index, labels, messages);
}

// Read the printed rows independently of the headings in the body. PDFKit
// writes the link actions in row order and the destination names in key order.
function checkContents(pdf: Buffer, roles: string[], messageCount = 0) {
  const pages = pageLayout(pdf);
  const { page: { margin, width, height }, fontSize } = makeTheme(false);
  const firstBody = pages.findIndex(({ lines }) => lines[0]?.text !== "Table of contents");
  assert.ok(firstBody > 0);
  const rows: { label: string; page: number }[] = [];
  const starts: typeof rows = [];
  const raw = pdf.toString("latin1");
  const refs = Array.from(raw.matchAll(/(\d+) 0 obj\n<<\n\/Type \/Page\b/g), (m) => m[1]);
  const destinations = new Map(Array.from(raw.matchAll(/\(([^()\n]+)\) \[(\d+) 0 R \/XYZ ([\d.]+) ([\d.]+) null\]/g),
    (m) => [m[1], { ref: m[2], left: Number(m[3]), top: Number(m[4]) }]));
  // Text matrices give baselines. Recover each heading's top using the embedded font.
  const ascent = Number(raw.match(/\/FontName \/\w+\+PTSans-Bold\b[^>]*\/Ascent (\d+)/)?.[1]) / 1000;
  assert.equal(refs.length, pages.length);
  const turns = roles.map((role, i) => `${i + 1}. ${role}`);
  const messages = Array.from({ length: messageCount }, (_, i) => `Message ${i + 1}`);
  const labels = [...turns, ...messages];
  assert.equal(destinations.size, labels.length);
  const heading = /^(?:\d+\. (USER|ASSISTANT|SYSTEM|SUB-AGENTS|AUTOMATIC SUMMARY)|Message \d+)$/;
  for (const [i, { lines }] of pages.entries()) {
    if (messageCount && i < firstBody) assert.equal(lines[1].text, "Turn 1");
    const footer = lines.at(-1)!;
    assert.equal(footer.text, `Page ${i + 1} of ${pages.length}`);
    assert.ok(footer.y > 15 && footer.y < margin);
    assert.ok(lines.length > 1);
    const previous = new Map<number, number>();
    for (const [j, line] of lines.slice(0, -1).entries()) {
      if (line.text === wrapLegend && line.y < margin) {
        assert.ok(line.y === footer.y && line.x === margin && i >= firstBody);
        continue;
      }
      assert.ok(line.y >= margin && line.y <= height - margin);
      if (!heading.test(line.text)) continue;
      if (i < firstBody) {
        const page = lines[j + 1];
        assert.match(page.text, /^\d+$/);
        assert.equal(line.y, page.y);
        assert.ok(line.x >= margin && page.x > line.x + 100 && page.x < width - margin);
        assert.ok((previous.get(line.x) ?? height) - line.y > 12);
        previous.set(line.x, line.y);
        rows.push({ label: line.text, page: Number(page.text) });
      } else {
        const target = destinations.get(line.text);
        assert.equal(target?.ref, refs[i]);
        assert.equal(target?.left, margin, `wrong left edge for ${line.text}`);
        const size = line.text.startsWith("Message ") ? fontSize.body : fontSize.small;
        assert.ok(target && Math.abs(target.top - line.y - size * ascent) < 0.001, `wrong top for ${line.text}`);
        starts.push({ label: line.text, page: i + 1 });
      }
    }
  }
  assert.deepEqual(starts.map((entry) => entry.label), labels);
  assert.deepEqual(rows, starts);
  assert.deepEqual(Array.from(raw.matchAll(/\/S \/GoTo\n\/D \(([^()]+)\)/g), (m) => m[1]), labels);
  checkBookmarks(raw, refs[0], turns, messages);
  return pages.slice(firstBody);
}

function checkSubagentPages(pdf: Buffer) {
  const pages = pageLayout(pdf);
  const { height } = makeTheme(false).page;
  assert.ok(pages.some((page) => page.guides.length > 0));
  for (const [i, { lines, guides }] of pages.entries()) {
    assert.ok(lines.length, `page ${i + 1} has no text`);
    const baselines = lines.map((line) => height - line.y);
    let previousEnd = 0;
    for (const { top, bottom } of guides.sort((a, b) => a.top - b.top)) {
      assert.ok(top >= previousEnd - 0.001, `overlapping guides on page ${i + 1}`);
      const last = baselines.filter((y) => top <= y && y <= bottom).at(-1);
      assert.ok(last !== undefined, `stranded guide on page ${i + 1}`);
      // Allow for descenders and the tool box's bottom padding.
      assert.ok(bottom - last <= 16, `guide below content on page ${i + 1}`);
      previousEnd = bottom;
    }
  }
  return pages;
}

function message(role: string, content: unknown) {
  return JSON.stringify({ type: role, sessionId: "synthetic", message: { role, content } });
}

function task(id: string, description: string) {
  return { type: "tool_use", name: "Task", id, input: { description, prompt: id } };
}

async function childTranscript(parent: string, id: string, description: string, ...lines: string[]) {
  const dir = join(parent, "subagents");
  await mkdir(dir, { recursive: true });
  const path = join(dir, id);
  await writeFile(path + ".meta.json", JSON.stringify({ description }));
  await writeFile(path + ".jsonl", lines.join("\n"));
  return path;
}

function child(parent: string, id: string, description: string, content: unknown, aiTitle = "Same title") {
  return childTranscript(parent, id, description, JSON.stringify({ type: "ai-title", aiTitle }), message("assistant", content));
}

const root = { type: "text", text: "ROOT" };
const markers = /ROOT|FIRSTCHILD|OTHERCHILD|GRANDCHILD|PARENTEND/g;
for (const scenario of ["one", "two", "nested"] as const) {
  async function setup(t: TestContext) {
    const { dir, convert } = await fixture(t);
    // A real sibling directory named "stdin" must still be ignored for pipes.
    const parent = join(dir, "stdin");
    const calls = scenario === "nested" ? [task("A", "Parent")] : [task("A", "Check"), task("B", "Check")];
    const source = message("assistant", [root, ...calls]);
    await writeFile(parent + ".jsonl", source);
    if (scenario === "nested") {
      const sub = await child(parent, "c", "Parent", [
        { type: "text", text: "FIRSTCHILD" }, task("B", "Nested"), { type: "text", text: "PARENTEND" },
      ]);
      await child(sub, "d", "Nested", "GRANDCHILD");
    } else {
      if (scenario === "two") await child(parent, "d", "Check", "OTHERCHILD");
      await child(parent, "c", "Check", "FIRSTCHILD");
    }
    return { dir, convert, source };
  }

  for (const mode of ["inline", "appendix"]) {
    test(`sub-agent transcripts appear once in order (${scenario}, ${mode})`, async (t) => {
      const { convert } = await setup(t);
      const flags = mode === "inline" ? [] : ["--subagents-mode", "appendix"];
      const { stdout } = await convert("stdin.jsonl", ...flags, "-o", "-");
      const pages = checkSubagentPages(stdout);
      const text = pages.flatMap((page) => page.lines.map((line) => line.text)).join("");
      const expected = scenario === "nested" ? ["FIRSTCHILD", "GRANDCHILD", "PARENTEND"]
        : scenario === "two" ? ["FIRSTCHILD", "OTHERCHILD"] : ["FIRSTCHILD"];
      assert.deepEqual(text.match(markers), ["ROOT", ...expected]);
      const appendix = text.indexOf("Appendix — Sub-agents");
      if (mode === "appendix") {
        assert.ok(text.indexOf("ROOT") < appendix && appendix < text.indexOf("FIRSTCHILD"));
      } else {
        assert.equal(appendix, -1);
      }
      assert.equal(text.match(/Tool: Task/g)?.length, 2);
      if (scenario === "nested") {
        assert.doesNotMatch(text, /Unassigned/);
        assert.match(text, /FIRSTCHILD.*Tool: Task.*GRANDCHILD.*PARENTEND/);
      } else {
        assert.match(text, /Tool: Task.*Tool: Task.*Unassigned sub-agents.*FIRSTCHILD/);
        assert.ok(text.lastIndexOf("Unassigned sub-agents") > appendix);
        assert.equal(text.match(/\(see appendix\)/g)?.length ?? 0, mode === "appendix" ? 1 : 0);
        assert.doesNotMatch(text.slice(0, text.indexOf("Unassigned sub-agents")), /Sub-agent:/);
      }
    });
  }

  test(`sub-agent exclusions keep only the root markers (${scenario})`, async (t) => {
    const { dir, convert, source } = await setup(t);
    const check = (pdf: Buffer) => {
      const text = pageText(pdf);
      assert.deepEqual(text.match(markers), ["ROOT"]);
      assert.doesNotMatch(text, /Unassigned|Sub-agent|see appendix/);
    };
    for (const flags of [["--no-subagents"], ["--subagents-mode", "none"]]) {
      check((await convert("stdin.jsonl", ...flags, "-o", "-")).stdout);
    }
    const pipe = convert("-", "-o", "-");
    pipe.child.stdin!.end(source);
    check((await pipe).stdout);
    await convert("review", "stdin.jsonl", "-o", "excerpt.pdf");
    check(await readFile(join(dir, "excerpt.pdf")));
  });
}

test("one task with two identical child answers keeps both unassigned", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "same");
  await writeFile(parent + ".jsonl", message("assistant", [root, task("A", "Check")]));
  for (const id of ["a", "b"]) await child(parent, id, "Check", "FIRSTCHILD");
  for (const mode of ["inline", "appendix"]) {
    const { stdout } = await convert("same.jsonl", "--subagents-mode", mode, "-o", "-");
    const text = pageText(stdout);
    assert.deepEqual(text.match(markers), ["ROOT", "FIRSTCHILD", "FIRSTCHILD"]);
    assert.match(text, /Unassigned sub-agents.*FIRSTCHILD.*FIRSTCHILD/);
    assert.doesNotMatch(text.slice(0, text.indexOf("Unassigned sub-agents")), /Sub-agent:/);
  }
});

test("sub-agent matches are local to each parent, across Task and Agent turns", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "mixed");
  await writeFile(parent + ".jsonl", [
    message("assistant", [root, task("A", "Check")]),
    message("user", [{ type: "tool_result", tool_use_id: "A", content: "RESULT" }]),
    message("assistant", [
      { ...task("B", "Check"), name: "Agent" }, { ...task("C", "Unique"), name: "Agent" },
      { ...task("D", "Unique"), name: "Bash" },
    ]),
  ].join("\n"));
  await child(parent, "a", "Check", "FIRSTCHILD");
  const sub = await child(parent, "b", "Unique", [task("E", "Check")]);
  await child(sub, "c", "Check", "GRANDCHILD");
  await child(parent, "z", "Unmatched", "OTHERCHILD");
  const { stdout } = await convert("mixed.jsonl", "-o", "-");
  const text = pageText(stdout);
  assert.deepEqual(text.match(markers), ["ROOT", "GRANDCHILD", "FIRSTCHILD", "OTHERCHILD"]);
  assert.match(text, /Tool: Task.*RESULT.*Tool: Agent.*Tool: Agent.*GRANDCHILD.*Tool: Bash.*Unassigned sub-agents.*FIRSTCHILD/);
});

test("filtering a sibling cannot make a shared description unique", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "filtered");
  await writeFile(parent + ".jsonl", message("assistant", [root, task("A", "Check")]));
  await child(parent, "a", "Check", "FIRSTCHILD");
  await child(parent, "b", "Check", [{ type: "thinking", thinking: "OTHERCHILD" }]);
  const { stdout } = await convert("filtered.jsonl", "--compact", "-o", "-");
  const text = pageText(stdout);
  assert.deepEqual(text.match(markers), ["ROOT", "FIRSTCHILD"]);
  assert.match(text, /Unassigned sub-agents.*FIRSTCHILD/);
});

test("deep sub-agent transcripts retain readable text and nesting across pages", async (t) => {
  const { dir, convert } = await fixture(t);
  let parent = join(dir, "deep");
  await writeFile(parent + ".jsonl", message("assistant", [root, task("A", "Check")]));
  const levels = Array.from({ length: 40 }, (_, i) => String(i + 1));
  for (const level of levels) {
    parent = await child(parent, "c", "Check", [
      { type: "text", text: "ENTER" + level },
      ...(level === levels.at(-1) ? [] : [task(level, "Check")]),
      { type: "text", text: "LEAVE" + level },
    ]);
  }
  for (const mode of ["inline", "appendix"]) {
    const { stdout } = await convert("deep.jsonl", "--subagents-mode", mode, "-o", "-");
    const pages = checkSubagentPages(stdout);
    const text = pages.flatMap((page) => page.lines.map((line) => line.text)).join("");
    assert.doesNotMatch(text, /Unassigned/);
    assert.match(text, /Level 40 · Sub-agent:.*ENTER40/);
    assert.deepEqual(text.match(/(?:ENTER|LEAVE)\d+/g), [
      ...levels.map((n) => "ENTER" + n), ...levels.slice().reverse().map((n) => "LEAVE" + n),
    ]);
  }
});

test("a child that fills the page breaks only for more content", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "full");
  await writeFile(parent + ".jsonl", message("assistant", [root, task("A", "Check")]));
  // 35 lines fit, but the trailing paragraph gap and turn separator don't.
  for (const count of [35, 36]) {
    await child(parent, "c", "Check", Array.from({ length: count }, (_, i) => `Line ${i + 1}`).join("\n"));
    const { stdout } = await convert("full.jsonl", "-o", "-");
    const pages = checkSubagentPages(stdout);
    assert.equal(pages.length, count === 35 ? 1 : 2);
    assert.equal(pages.at(-1)!.lines.at(-1)!.text, `Line ${count}`);
    for (const { guides } of pages) assert.equal(guides.length, 1);
  }
});

for (const depth of [27, 40]) {
  test(`ending at depth ${depth} leaves no trailing guides or empty pages`, async (t) => {
    const { dir, convert } = await fixture(t);
    const aiTitle = "Weekly sales review";
    const answer = "Last answer. All groups were inspected.";
    const review = (i: number) => [
      { type: "text", text: `Review ${i}.` },
      {
        type: "tool_use", name: "Task", id: String(i),
        input: { description: `Inspect group ${i}`, prompt: `Review example ${i}` },
      },
    ];
    let parent = join(dir, "sales");
    await writeFile(parent + ".jsonl", [
      JSON.stringify({ type: "ai-title", aiTitle }), message("assistant", review(1)),
    ].join("\n"));
    for (let i = 1; i <= depth; i++) {
      parent = await child(parent, `unit${i}`, `Inspect group ${i}`,
        i === depth ? [{ type: "text", text: answer }] : review(i + 1), aiTitle);
    }
    for (const mode of ["appendix", "inline"]) {
      const { stdout } = await convert("sales.jsonl", "--subagents-mode", mode, "-o", "-");
      const pages = checkSubagentPages(stdout);
      assert.equal(pages.at(-1)!.lines.at(-1)!.text, answer);
    }
  });
}

function png(data: string) {
  return { type: "image", source: { type: "base64", media_type: "image/png", data } };
}

// Synthetic 32 x 18 and 18 x 32 screenshots with equal red and blue bands.
const wide = png("iVBORw0KGgoAAAANSUhEUgAAACAAAAASCAIAAAC1qksFAAAAIklEQVR4nGP4z8BAU0Rb00ctGLVgiFgwHPwwasGoBYPdAgANPT3fQXp9aQAAAABJRU5ErkJggg==");
const tall = png("iVBORw0KGgoAAAANSUhEUgAAABIAAAAgCAIAAACQHr+mAAAAIElEQVR4nGP4z8BABiJHz6i2UW2j2oaIM0e1jWobDtoAvmw93z84X6oAAAAASUVORK5CYII=");

for (const [count, screenshot] of [[1, wide], [20, wide], [40, wide], [20, tall]] as const) {
  const shape = screenshot === wide ? "wide" : "tall";
  test(`${shape} screenshot fits inside the margins in both themes (preceding lines: ${count})`, async (t) => {
    const { dir, convert } = await fixture(t);
    const before = Array.from({ length: count }, (_, i) => `Line ${i + 1}`);
    await writeFile(join(dir, "screen.jsonl"), [
      JSON.stringify({ type: "ai-title", aiTitle: "Demo" }),
      message("user", [{ type: "text", text: before.join("\n") }, screenshot, { type: "text", text: "AFTER" }]),
    ].join("\n"));

    for (const dark of [false, true]) {
      const { stdout } = await convert("convert", "screen.jsonl", ...(dark ? ["--dark"] : []), "-o", "-");
      const pages = pageLayout(stdout);
      const images = pages.flatMap((page) => page.images);
      assert.equal(images.length, 1);
      const image = images[0];
      const { width, height, margin } = makeTheme(dark).page;
      const bottom = image.top + image.height;
      assert.equal(image.x, margin);
      assert.equal(image.width, screenshot === wide ? width - 2 * margin - 20 : 180);
      const expectedHeight = screenshot === wide ? image.width * 9 / 16 : 320;
      assert.ok(Math.abs(image.height - expectedHeight) < 0.001);
      assert.ok(image.top >= margin && bottom <= height - margin, `image spans y=${image.top}..${bottom}`);
      assert.equal(pages.length, count === 40 ? 2 : 1);
      const last = pages.at(-1)!;
      assert.equal(last.images[0], image);
      const firstText = pages[0].lines.slice(3).map((line) => line.text);
      if (count === 40) {
        assert.deepEqual(firstText, before);
        assert.deepEqual(last.lines.map((line) => line.text), ["AFTER"]);
        assert.equal(image.top, margin);
      } else {
        assert.deepEqual(firstText, [...before, "AFTER"]);
        // Text matrices use a bottom-up baseline.
        assert.ok(height - last.lines.at(-2)!.y < image.top);
      }
      const gap = height - last.lines.at(-1)!.y - bottom;
      assert.ok(gap > 10 && gap < 30, `AFTER baseline is ${gap} pt below the screenshot`);
    }

    if (count === 40) {
      await convert("review", "screen.jsonl", "-o", "excerpt.pdf");
      const pdf = await readFile(join(dir, "excerpt.pdf"));
      assert.deepEqual(pageLines(pdf).slice(3), [...before, "AFTER"]);
      assert.doesNotMatch(pdf.toString("latin1"), /\/Subtype\s*\/Image/);
    }
  });
}

test("unreadable screenshots keep their placeholder without embedding invalid data", async (t) => {
  const { dir, convert } = await fixture(t);
  const zeroWidth = png("iVBORw0KGgoAAAANSUhEUgAAAAAAAAASCAIAAAD690jVAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII=");
  const invalid = png(Buffer.from("INVALIDMARK").toString("base64"));
  await writeFile(join(dir, "images.jsonl"), message("assistant", [
    { type: "text", text: "BEFORE" }, invalid, zeroWidth, { type: "text", text: "END" },
  ]));
  const { stdout, stderr } = await convert("images.jsonl", "-o", "-");
  assert.doesNotMatch(stdout.toString("latin1"), /\/Subtype\s*\/Image|INVALIDMARK/);
  assert.doesNotMatch(stderr.toString(), /INVALIDMARK/);
  const pages = pageLayout(stdout);
  assert.equal(pages.length, 1);
  assert.deepEqual(pages[0].lines.slice(3).map((line) => line.text), [
    "BEFORE", "[image attachment: image/png]", "[image attachment: image/png]", "END",
  ]);
});

test("font notices include both complete licenses without reading a session", async (t) => {
  const { convert } = await fixture(t);
  const { stdout } = await convert("--font-licenses");
  for (const name of ["pt-sans", "pt-mono"]) {
    const path = createRequire(import.meta.url).resolve(`@expo-google-fonts/${name}/LICENSE_FONT`);
    assert.ok(stdout.includes(await readFile(path)));
  }
});

test("standalone Bun exports and font notices work away from node_modules", {
  skip: process.env.J2PDF_TEST_BUN !== "1" && "Run with J2PDF_TEST_BUN=1 and Bun installed",
}, async (t) => {
  const { dir, convert } = await fixture(t);
  const binary = join(dir, process.platform === "win32" ? "j2pdf.exe" : "j2pdf");
  await run("bun", ["build", "--compile", cli, "--outfile", binary], { env: cliEnv(dir) });
  const standalone = (...args: string[]) => run(binary, args, {
    cwd: dir, env: cliEnv(dir),
    encoding: "buffer", timeout: 30000,
  });
  assert.deepEqual((await standalone("--font-licenses")).stdout, (await convert("--font-licenses")).stdout);
  await writeFile(join(dir, "lang.jsonl"), message("user", "București Привет"));
  for (const command of ["convert", "review"]) {
    const out = command + ".pdf";
    await standalone(command, "lang.jsonl", "-o", out);
    const pdf = await readFile(join(dir, out));
    assertPdf(pdf);
    assert.match(pageText(pdf), /București Привет/);
  }
});

test("light, dark and review preserve selectable multilingual text and report missing glyphs once", async (t) => {
  const { dir, convert } = await fixture(t);
  const wrapped = "București Привет ".repeat(7).trim();
  await writeFile(join(dir, "lang.jsonl"), [
    JSON.stringify({ type: "ai-title", aiTitle: "București 東京" }),
    message("user", "ASCII start\ncafé\nBucurești\nПривет\n東京\n✅\nASCII end\n" + wrapped),
    message("assistant", [{ type: "text", text: "Mulțumesc\nСпасибо\n完了\n" + "🚀".repeat(200) }]),
  ].join("\n"));
  for (const mode of ["light", "dark", "review"]) {
    const review = mode === "review";
    const flags = mode === "dark" ? ["--dark"] : [];
    const { stdout, stderr } = await convert(review ? "review" : "convert", "lang.jsonl",
      ...flags, "-o", review ? "excerpt.pdf" : "-");
    const log = stderr.toString();
    const warnings = log.split("\n").filter((line) => line.includes("Unsupported characters"));
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].length < 100);
    assert.doesNotMatch(log, /București|東京|Привет|✅|完了|🚀|ASCII|Mulțumesc|Спасибо|café/);
    const pdf = review ? await readFile(join(dir, "excerpt.pdf")) : stdout;
    const lines = pageLines(pdf);
    assert.equal(lines[0], review ? "Conversation excerpt" : "București ◊◊");
    if (review) assert.equal(property(pdf, "Title"), "Conversation excerpt");
    assert.deepEqual(lines.slice(2).map((line) => line.trimEnd()), [
      "USER", "ASCII start", "café", "București", "Привет", "◊◊", "◊", "ASCII end",
      "București Привет ".repeat(6).trim(), "București Привет",
      "ASSISTANT", "Mulțumesc", "Спасибо", "◊◊", "◊".repeat(93), "◊".repeat(93), "◊".repeat(14),
    ]);
  }
});

test("embedded faces wrap long words and tool output, and review ignores private glyphs", async (t) => {
  const { dir, convert } = await fixture(t);
  const token = "ghp_" + "SyntheticQuestion".repeat(2);
  const input = [
    JSON.stringify({ type: "ai-title", aiTitle: "Łódź · Київ" }),
    message("user", "Bucures\u0326ti " + token + "\n" + "Ж".repeat(65)),
    message("assistant", [
      { type: "thinking", thinking: "Děkuji Дякую" },
      { type: "tool_use", name: "Bash", input: { command: "Привіт ȘȚ" } },
    ]),
    message("user", [{ type: "tool_result", content: "Щ".repeat(90) }]),
  ];
  await writeFile(join(dir, "lang.jsonl"), input.join("\n"));
  const full = await convert("lang.jsonl", "--redact", "-o", "-");
  assert.doesNotMatch(full.stderr.toString(), /Unsupported characters|SyntheticQuestion/);
  const lines = pageLines(full.stdout);
  assert.equal(lines[0], "Łódź · Київ");
  assert.deepEqual(lines.slice(3, 6), ["București [redacted:github-token]", "Ж".repeat(58), "Ж".repeat(7)]);
  assert.match(lines.join(""), /Děkuji ДякуюTool: Bash.*Привіт ȘȚ/);
  assert.deepEqual(lines.slice(-3), ["Result", "Щ".repeat(83), "Щ".repeat(7)]);

  await writeFile(join(dir, "private.jsonl"), input.join("\n").replaceAll(/Łódź|Děkuji|Bash|Щ/g, "秘"));
  const { stderr } = await convert("review", "private.jsonl", "-o", "clean.pdf");
  assert.doesNotMatch(stderr.toString(), /Unsupported characters|SyntheticQuestion|秘/);
  const pdf = await readFile(join(dir, "clean.pdf"));
  assert.equal(property(pdf, "Title"), "Conversation excerpt");
  assert.equal(pageText(pdf), "Conversation excerptturns: 1USERBucurești [redacted:github-token]" + "Ж".repeat(65));
});

for (const [mode, ...flags] of [["review"], ["convert"], ["convert", "--compact"]]) {
  test(`${[mode, ...flags].join(" ")} --toc keeps the start of a numbered reply visible`, async (t) => {
    const { dir, convert } = await fixture(t);
    await writeFile(join(dir, "reply.jsonl"), message("assistant", "1. Wait."));
    await convert(mode, "reply.jsonl", ...flags, "--toc", "-o", "reply.pdf");
    const body = checkContents(await readFile(join(dir, "reply.pdf")), ["ASSISTANT"]);
    assert.equal(body.length, 1);
    const { margin } = makeTheme(false).page;
    assert.deepEqual(body[0].lines.slice(-3, -1).map(({ text, x }) => [text, x]), [
      ["1. ASSISTANT", margin + 6], ["1. Wait.", margin],
    ]);
  });
}

for (const [mode, marker] of [["convert", "- "], ["review", "1. "]] as const) {
  test(`${mode} keeps a list marker with the start of an oversized word across a page break`, async (t) => {
    const { dir, convert } = await fixture(t);
    for (const count of [40, 41, 42]) {
      const dialogue = [
        message("user", "Ready?"),
        message("assistant", "row\n".repeat(count) + marker + "Ж".repeat(59)),
      ];
      if (mode === "review") dialogue.unshift(message("assistant", "Before the excerpt"));
      await writeFile(join(dir, "list.jsonl"), dialogue.join("\n"));
      const flags = mode === "review" ? ["--turns=2..3"] : [];
      await convert(mode, "list.jsonl", ...flags, "--toc", "-o", count + ".pdf");
      const body = checkContents(await readFile(join(dir, count + ".pdf")), ["USER", "ASSISTANT"]);
      // The first body page has room for 42 lines of the reply, including the list.
      const reply = body.map(({ lines }) => lines.slice(0, -1).map((line) => line.text));
      reply[0] = reply[0].slice(reply[0].indexOf("2. ASSISTANT") + 1);
      const expected = [...Array(count).fill("row"), marker + "Ж".repeat(57), "ЖЖ"];
      assert.deepEqual(reply, [expected.slice(0, 42), expected.slice(42)].filter((page) => page.length));
    }
  });
}

test("compact prose splits only overwide words and preserves marker spacing and accents", async (t) => {
  const { dir, convert } = await fixture(t);
  const fit = "Ж".repeat(57);
  const accented = "Ж".repeat(55) + "\u0301";
  const lines = [
    "- Short item", "- " + fit, "- " + fit + "Ж", "- " + fit + "ЖЖ",
    "  •\t" + accented + "ЖЖЖЖ end", fit + " notes", "Label " + fit + "ЖЖ",
  ];
  await writeFile(join(dir, "list.jsonl"), message("assistant", lines.join("\r\n")));
  const { stdout } = await convert("list.jsonl", "--compact", "-o", "-");
  // 58 letters fit a fresh line. Only the 59th makes a hard break necessary.
  assert.deepEqual(pageLines(stdout).slice(3), [
    "- Short item", "- " + fit, "- ", fit + "Ж", "- " + fit, "ЖЖ",
    "  •    " + accented, "ЖЖЖЖ end", fit + " ", "notes", "Label ", fit + "Ж", "Ж",
  ]);
});

// Match each drawing to its physical row, including the first row after a page break.
function markedCode(pages: ReturnType<typeof pageLayout>) {
  const { margin, height } = makeTheme(false).page;
  return pages.flatMap(({ lines, arrows }) => {
    const marked = arrows.map(({ x, y }) => {
      const line = lines.find((l) => l.font === "PTMono-Regular" && Math.abs(height - l.y - y) < 4);
      assert.ok(line && x > line.x - 10 && x + 6 < line.x, "arrow inside left padding");
      return line.text;
    });
    const legends = lines.filter((l) => l.text === wrapLegend && l.y < margin);
    assert.equal(legends.length, arrows.length ? 1 : 0);
    return marked;
  });
}

for (const mode of ["convert", "review"]) {
  test(`${mode} distinguishes a wrapped Python comment from a real statement with --toc`, async (t) => {
    const { dir, convert } = await fixture(t);
    const prefix = "# " + "x".repeat(81);
    const assignment = 'color = "green"';
    const review = mode === "review";
    for (const newline of [true, false]) {
      const code = "# note\n".repeat(46) + prefix + (newline ? "\n" : "") + assignment;
      await writeFile(join(dir, "color.jsonl"), [
        message("user", "Pick a color."), message("assistant", "Here is an example."),
        message("assistant", "```python\n" + code + "\n```"),
      ].join("\n"));
      const output = newline ? "statement.pdf" : "comment.pdf";
      await convert(mode, "color.jsonl", ...(review ? ["--turns", "3..3"] : []), "--toc", "-o", output);
      const pdf = await readFile(join(dir, output));
      const body = checkContents(pdf, review ? ["ASSISTANT"] : ["USER", "ASSISTANT", "ASSISTANT"]);
      assert.equal(body.length, 2);
      if (review) {
        assert.equal(body[0].lines.at(-2)!.text, prefix);
        assert.equal(body[1].lines[0].text, assignment);
        assert.doesNotMatch(pageText(pdf), /Pick a color|Here is an example/);
      }
      const codeLines = body.flatMap(({ lines }) => lines.filter((l) => l.font === "PTMono-Regular"));
      assert.deepEqual(codeLines.map((l) => l.text), [...Array(46).fill("# note"), prefix, assignment]);
      assert.deepEqual(markedCode(body), newline ? [] : [assignment]);
    }
  });
}

test("code wrap markers respect exact widths, real newlines and filtered turns", async (t) => {
  const { dir, convert } = await fixture(t);
  const short = "# " + "x".repeat(32);
  const full = "a".repeat(83);
  // A single source line spans two pages. Each chunk has a distinct start.
  const more = Array.from({ length: 55 }, (_, i) => String(i).padEnd(83, "b"));
  const rows = [short + 'color = "green"', short, 'color = "green"', full.slice(1), full, full + "!", "",
    full + more.join("") + "  end", "  next"];
  await writeFile(join(dir, "widths.jsonl"), [
    message("user", "```\n" + full + "HIDDEN\n```"),
    message("assistant", ["```", ...rows, "```"].join("\r\n")),
    message("assistant", "Done."),
  ].join("\n"));
  for (const mode of ["convert", "review"]) {
    await convert(mode, "widths.jsonl", "--only=assistant", "--toc", "-o", mode + ".pdf");
    const pdf = await readFile(join(dir, mode + ".pdf"));
    const body = checkContents(pdf, ["ASSISTANT", "ASSISTANT"]);
    assert.equal(body.length, 2);
    assert.doesNotMatch(pageText(pdf), /HIDDEN/);
    const code = body.flatMap(({ lines }) => lines.filter((l) => l.font === "PTMono-Regular"));
    assert.deepEqual(code.map((l) => l.text), [...rows.slice(0, 5), full, "!", full, ...more, "  end", "  next"]);
    assert.deepEqual(markedCode(body), ["!", ...more, "  end"]);
  }
});

test("nested code wraps inside its own box without marking prose or tool results", async (t) => {
  const { dir, convert } = await fixture(t);
  const full = "n".repeat(80); // 14 pt nesting leaves room for 80 columns.
  await writeFile(join(dir, "nested.jsonl"), [
    message("assistant", [task("a", "Check")]),
    message("user", [{ type: "tool_result", tool_use_id: "a", content: "x".repeat(180) }]),
  ].join("\n"));
  await child(join(dir, "nested"), "a", "Check", [
    "p".repeat(190), "```ts", full, full + "tail", "```",
  ].join("\n"));
  const { stdout } = await convert("nested.jsonl", "--dark", "-o", "-");
  const pages = checkSubagentPages(stdout);
  assert.deepEqual(markedCode(pages), ["tail"]);
  const nested = positionedLines(stdout).filter((l) => l.text === full || l.text === "tail");
  assert.deepEqual(nested.map((l) => l.text), [full, full, "tail"]);
  assert.ok(nested.every((l) => l.x === makeTheme(true).page.margin + 14 + 10));
});

test("fenced JavaScript keeps distinct Unicode identifiers in selectable text", async (t) => {
  const { dir, convert } = await fixture(t);
  const composed = "caf\u00e9";
  const decomposed = "cafe\u0301";
  const source = [
    `const ${composed} = 1;`,
    `const ${decomposed} = 2;`,
    `console.log(${composed}, ${decomposed});`,
    `console.log(${composed}, ${composed});`,
    `console.log(${decomposed}, ${composed}, ${decomposed}, ${composed});`,
  ];
  // The accent belongs to the last of the 83 cells, even at a hard wrap.
  const edge = "// " + "x".repeat(76) + decomposed;
  const prose = "Bucures\u0326ti Привет " + decomposed;
  await writeFile(join(dir, "names.jsonl"), [
    message("user", "Show both names."),
    message("assistant", [prose, "```js", ...source, edge + composed + decomposed, "```", prose].join("\n")),
  ].join("\n"));

  for (const [mode, ...flags] of [["convert"], ["convert", "--only=assistant"], ["review"]]) {
    const output = mode + flags.length + ".pdf";
    const { stderr } = await convert(mode, "names.jsonl", ...flags, "-o", output);
    assert.doesNotMatch(stderr.toString(), /Unsupported characters/);
    const pages = pageLayout(await readFile(join(dir, output)));
    const lines = pages.flatMap((page) => page.lines);
    assert.equal(lines.filter((l) => l.text === "București Привет café").length, 2);
    const code = lines.filter((l) => l.font === "PTMono-Regular").map((l) => l.text);
    assert.deepEqual(code, [...source, edge, composed + decomposed]);
    assert.deepEqual(markedCode(pages), [composed + decomposed]);
    const check = spawnSync(process.execPath, ["--check"], {
      input: code.slice(0, source.length).join("\n"), cwd: dir, env: cliEnv(dir),
    });
    assert.equal(check.status, 0, check.stderr.toString());
  }
});

test("fenced code warns once for unrenderable marks without exposing masked or filtered text", async (t) => {
  const { dir, convert } = await fixture(t);
  const token = "ghp_" + "SyntheticQuestion".repeat(2);
  await writeFile(join(dir, "marks.jsonl"), [
    message("user", "```\nHIDDEN\n```"),
    message("assistant", ["```", "s\u0326 ș s\u0326 " + token, "q\u0338 q\u0301", "```"].join("\n")),
  ].join("\n"));
  const { stderr } = await convert("review", "marks.jsonl", "--only=assistant", "-o", "marks.pdf");
  assert.equal(stderr.toString().match(/Unsupported characters/g)?.length, 1);
  assert.doesNotMatch(stderr.toString(), /SyntheticQuestion|HIDDEN|q\u0338/);
  assert.deepEqual(pageLines(await readFile(join(dir, "marks.pdf"))).slice(3), [
    "s\u0326 ș s\u0326 [redacted:github-token]", "q◊ q◊",
  ]);
});

test("fenced dialogue keeps selectable code, spacing and page breaks in both themes and review", async (t) => {
  const { dir, convert } = await fixture(t);
  const rows = Array.from({ length: 75 }, (_, i) => "  tree_" + (i + 1));
  const long = "branch_".repeat(26);
  const snippet = [
    "Check the grove.", "```ts", "\tlet  oak = 1", "", long, ...rows, "```", "All done.",
  ].join("\r\n");
  await writeFile(join(dir, "trees.jsonl"), message("assistant", snippet));
  for (const mode of ["light", "dark", "review"]) {
    const flags = mode === "dark" ? ["--dark", "--compact"] : [];
    await convert(mode === "review" ? "review" : "convert", "trees.jsonl", ...flags, "-o", mode + ".pdf");
    const pages = pageLayout(await readFile(join(dir, mode + ".pdf")));
    assert.ok(pages.length > 1);
    assert.deepEqual(markedCode(pages), [long.slice(83, 166), long.slice(166)]);
    const lines = pages.flatMap((page) => page.lines.filter((l) => l.text !== wrapLegend));
    assert.ok(pages.every((page) => page.lines.some((line) => line.text.startsWith("  tree_"))));
    assert.match(lines[1].text, /turns: 1$/);
    assert.deepEqual(lines.slice(2).map((line) => line.text), [
      "ASSISTANT", "Check the grove.", "ts", "    let  oak = 1",
      long.slice(0, 83), long.slice(83, 166), long.slice(166), ...rows, "All done.",
    ]);
    assert.equal(lines[3].font, "PTSans-Regular");
    assert.equal(lines.at(-1)!.font, "PTSans-Regular");
    const code = lines.slice(5, -1);
    const { page, fontSize } = makeTheme(mode === "dark");
    for (const line of code) {
      assert.equal(line.font, "PTMono-Regular");
      assert.equal(line.x, page.margin + 10);
      assert.ok(line.y >= page.margin && line.y <= page.height - page.margin);
      // PT Mono advances by 0.6 em per character.
      assert.ok(line.x + line.text.length * fontSize.mono * 0.6 <= page.width - page.margin - 10);
    }
    assert.ok(Math.abs((code[0].y - code[1].y) - 2 * (code[1].y - code[2].y)) < 0.001);
    if (mode === "review") assert.equal(lines[0].text, "Conversation excerpt");
  }
});

test("a fenced message keeps its heading on the right page without adding a blank page", async (t) => {
  const { dir, convert } = await fixture(t);
  const rows = (n: number) => Array.from({ length: n }, (_, i) => "Oak " + (i + 1)).join("\n");
  // 40 lines leave room for a heading but not the tag and first line.
  // 47 code lines fit below the cover with no space left for trailing prose.
  await writeFile(join(dir, "pages.jsonl"), [
    message("assistant", rows(40)), message("assistant", "```ts\n" + rows(47) + "\n```\n"),
  ].join("\n"));
  await convert("review", "pages.jsonl", "-o", "both.pdf");
  const pages = pageLayout(await readFile(join(dir, "both.pdf")));
  assert.equal(pages.length, 2);
  assert.equal(pages[0].lines.at(-1)!.text, "Oak 40");
  assert.deepEqual(pages[1].lines.slice(0, 3).map((line) => line.text), ["ASSISTANT", "ts", "Oak 1"]);
  await convert("review", "pages.jsonl", "--turns", "2..2", "-o", "second.pdf");
  const selected = pageLayout(await readFile(join(dir, "second.pdf")));
  assert.equal(selected.length, 1);
  assert.equal(selected[0].lines.at(-1)!.text, "Oak 47");
});

function timedDialogue(count: number, last: string) {
  return ["Ready?", Array(count).fill("row").join("\n"), last].map((content, i) => {
    const role = i === 1 ? "assistant" : "user";
    const timestamp = `2026-03-05T05:00:0${i}Z`;
    return JSON.stringify({ type: role, sessionId: "synthetic", timestamp, message: { role, content } });
  }).join("\n");
}

test("a turn's timestamp and first line fit with its bookmark or move together", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const count of [36, 37, 38]) {
    await writeFile(join(dir, "timed.jsonl"), timedDialogue(count, "Next question?"));
    const { stdout } = await convert("convert", "timed.jsonl", "--toc", "-o", "-");
    const body = checkContents(stdout, ["USER", "ASSISTANT", "USER"]);
    assert.equal(body.length, count === 36 ? 1 : 2);
    assert.deepEqual(body.at(-1)!.lines.slice(-4, -1).map((l) => l.text),
      ["3. USER", "2026-03-05 05:00:02Z", "Next question?"]);
  }
});

test("a full page of leading whitespace can flow without splitting the heading and timestamp", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const count of [37, 38]) {
    await writeFile(join(dir, "long-gap.jsonl"), timedDialogue(count, "\n".repeat(50) + "Next question?"));
    const { stdout } = await convert("long-gap.jsonl", "--toc", "-o", "-");
    const body = checkContents(stdout, ["USER", "ASSISTANT", "USER"]);
    assert.equal(body.length, count === 37 ? 2 : 3);
    assert.deepEqual(body.at(-2)!.lines.slice(-3, -1).map((l) => l.text), ["3. USER", "2026-03-05 05:00:02Z"]);
    assert.equal(body.at(-1)!.lines[0].text, "Next question?");
  }
});

test("compact without an index keeps whitespace through the first visible prose line", async (t) => {
  const { dir, convert } = await fixture(t);
  const question = "  Încă o întrebare?  ";
  const last = ["", " \t", question, "Another line"].join("\r\n");
  for (const count of [34, 35]) {
    await writeFile(join(dir, "spaces.jsonl"), timedDialogue(count, last));
    const { stdout } = await convert("spaces.jsonl", "--compact", "-o", "-");
    const pages = pageLayout(stdout);
    // At 34 rows only the question fits. The following line can break normally.
    const text = pages[count === 34 ? 0 : 1].lines.map((l) => l.text);
    const start = text.lastIndexOf("USER");
    assert.deepEqual(text.slice(start, start + 4),
      ["USER", "2026-03-05 05:00:02Z", "     ", question]);
    assert.equal(pages[1].lines.at(-1)!.text, "Another line");
  }
});

for (const mode of ["convert", "review"]) {
  test(`${mode} keeps the heading, leading whitespace, fence label and first code line together`, async (t) => {
    const { dir, convert } = await fixture(t);
    const code = "const oraș = 'Iași';";
    for (const count of [35, 36, 37, 38, 39]) {
      const lines = [
        message("user", "Ready?"), message("assistant", Array(count).fill("row").join("\n")),
        message("user", ["", "```ts", code, "```"].join("\n")),
      ];
      if (mode === "review") lines.unshift(message("assistant", "Before the excerpt"));
      await writeFile(join(dir, "fence.jsonl"), lines.join("\n"));
      const flags = mode === "review" ? ["--turns=2..4"] : [];
      await convert(mode, "fence.jsonl", ...flags, "--toc", "-o", count + ".pdf");
      const body = checkContents(await readFile(join(dir, count + ".pdf")), ["USER", "ASSISTANT", "USER"]);
      assert.equal(body.length, count === 35 ? 1 : 2);
      assert.deepEqual(body.at(-1)!.lines.slice(-4, -1).map((l) => l.text), ["3. USER", "ts", code]);
    }
  });
}

test("--toc bookmarks follow actual page breaks through three contents pages and a long fenced turn", async (t) => {
  const { dir, convert } = await fixture(t);
  const roles = Array.from({ length: 141 }, (_, i) => i % 3 ? "ASSISTANT" : "USER");
  const code = Array.from({ length: 108 }, (_, i) => "  рядок_" + i);
  const input = roles.map((role, i) => {
    // The second heading must move to the next page with its first line of code.
    const text = i === 0 ? "Київ\n".repeat(39) + "Start"
      : i === 1 ? ["```ts", ...code, "```", "End"].join("\n") : "Reply " + i;
    return message(role.toLowerCase(), text);
  });
  await writeFile(join(dir, "long.jsonl"), input.join("\n"));
  await convert("review", "long.jsonl", "--toc", "-o", "index.pdf");
  const pdf = await readFile(join(dir, "index.pdf"));
  const body = checkContents(pdf, roles);
  assert.equal(pageLines(pdf).filter((line) => line === "Table of contents").length, 3);
  assert.deepEqual(body[1].lines.slice(0, 3).map((line) => line.text), ["2. ASSISTANT", "ts", code[0]]);
  assert.deepEqual(body.flatMap(({ lines }) => lines.filter((l) => l.font === "PTMono-Regular")
    .map((l) => l.text)), code);

  // Apart from heading numbers and footers the entire body should be unchanged.
  await convert("review", "long.jsonl", "-o", "plain.pdf");
  const plainPdf = await readFile(join(dir, "plain.pdf"));
  assert.doesNotMatch(plainPdf.toString("latin1"), /\/Outlines|\/UseOutlines/);
  const plain = pageLayout(plainPdf);
  assert.deepEqual(body.map(({ lines }) => lines.slice(0, -1).map((line) => ({
    ...line, text: line.text.replace(/^\d+\. /, ""),
  }))), plain.map((page) => page.lines));
});

test("--toc counts filtered main turns once across inline and appendix page breaks", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "main.jsonl"), [
    message("assistant", [{ type: "thinking", thinking: "HIDDEN" }]),
    message("assistant", [task("a", "child")]),
    message("user", [{ type: "tool_result", content: "Result line" }]),
    message("user", "Привіт"),
  ].join("\n"));
  const sub = await child(join(dir, "main"), "a", "child", [task("b", "grandchild")]);
  await child(sub, "b", "grandchild", "Nested\n".repeat(105) + "Child end");
  for (const mode of ["inline", "appendix", "none"]) {
    const { stdout } = await convert("main.jsonl", "--compact", "--dark", "--toc", "--subagents-mode", mode, "-o", "-");
    const body = checkContents(stdout, ["ASSISTANT", "SYSTEM", "USER"]);
    const text = body.flatMap(({ lines }) => lines.map((l) => l.text)).join("");
    assert.doesNotMatch(text, /HIDDEN/);
    assert.equal(text.match(/Child end/g)?.length ?? 0, mode === "none" ? 0 : 1);
    assert.equal(body[0].lines.some((l) => l.text === "3. USER"), mode !== "inline");
    assert.equal(body.length > 2, mode !== "none");
  }
});

test("review selects and masks whole messages before laying out multiple fences", async (t) => {
  const { dir, convert } = await fixture(t);
  const secret = "Bearer " + "Fictional".repeat(3);
  await writeFile(join(dir, "pair.jsonl"), [
    message("assistant", "```\nExcluded\n```"),
    message("user", [
      { type: "text", text: "```c++\n  " + secret + "\n```\nNext\n```\n<b>café</b>\n```" },
      { type: "tool_result", content: "```\nPrivate\n```" },
      { type: "text", text: "After" },
    ]),
    message("assistant", "Outside"),
  ].join("\n"));
  await convert("review", "pair.jsonl", "--turns", "2..2", "-o", "pair.pdf");
  const lines = positionedLines(await readFile(join(dir, "pair.pdf")));
  assert.deepEqual(lines.map((line) => line.text), [
    "Conversation excerpt", "turns: 1", "USER", "c++", "  [redacted:bearer]", "Next", "<b>café</b>", "After",
  ]);
  assert.deepEqual(lines.filter((line) => line.font === "PTMono-Regular").map((line) => line.text),
    ["  [redacted:bearer]", "<b>café</b>"]);
});

test("inline, unsupported and split fences stay literal, including inside tool results", async (t) => {
  const { dir, convert } = await fixture(t);
  const literal = [
    "Use `oak` or ```elm```.", "```inline```", "~~~js", "a", "~~~", "````md", "```js", "b", "```", "````",
    "```ts extra", "c", "```", "```" + "x".repeat(33), "d", "```", "```ts", "unclosed",
  ];
  const result = ["```js", "  tool", "```"];
  await writeFile(join(dir, "literal.jsonl"), [
    message("assistant", [
      { type: "text", text: literal.join("\n") }, { type: "text", text: "sibling\n```" },
    ]),
    message("assistant", "```js\nfirst record"),
    message("assistant", "new record\n```"),
    message("user", [{ type: "tool_result", content: result.join("\n") }]),
  ].join("\n"));
  const { stdout } = await convert("literal.jsonl", "-o", "-");
  const lines = positionedLines(stdout).slice(3);
  assert.deepEqual(lines.map((line) => line.text), [
    ...literal, "sibling", "```", "ASSISTANT", "```js", "first record",
    "ASSISTANT", "new record", "```", "SYSTEM", "Result", ...result,
  ]);
  assert.deepEqual(lines.filter((line) => line.font === "PTMono-Regular").map((line) => line.text), result);
});

test("wrapped tool results keep whole paths and identifiers searchable in all three exports", async (t) => {
  const { dir, convert } = await fixture(t);
  const report = [
    ["Error: cannot resolve module from ", "packages/billing/src/handlers/createMonthlyStatement.ts"],
    ["Running integration test suite for billing statement generation: ", "reconcilePendingTransactions"],
    ["npm test --workspace packages/invoicing -- --runTestsByPath ", "tests/billing/parseInvoice.test.ts"],
  ];
  const content = report.map(([prefix, field]) => prefix + field).join("\n");
  await writeFile(join(dir, "build.jsonl"), [
    message("user", "Check the build."),
    message("assistant", [{ type: "tool_use", id: "t", name: "Bash", input: { command: "npm test" } }]),
    message("user", [{ type: "tool_result", tool_use_id: "t", content }]),
    message("assistant", "Done."),
  ].join("\n"));

  for (const flags of [[], ["--dark"], ["--redact", "--compact", "--no-subagents"]]) {
    const { stdout } = await convert("convert", "build.jsonl", ...flags, "-o", "-");
    // Joining adjacent lines would hide a split identifier from this check.
    const lines = pageLines(stdout);
    assert.deepEqual(lines.slice(lines.indexOf("Result")), ["Result", ...report.flat(), "ASSISTANT", "Done."]);
  }
  await convert("review", "build.jsonl", "-o", "excerpt.pdf");
  assert.deepEqual(pageLines(await readFile(join(dir, "excerpt.pdf"))), [
    "Conversation excerpt", "turns: 2", "USER", "Check the build.", "ASSISTANT", "Done.",
  ]);
});

test("tool output preserves spaces, blank lines and every character of a long field", async (t) => {
  const { dir, convert } = await fixture(t);
  const content = "  A  B\n\n" + "x".repeat(100) + "\nEND";
  await writeFile(join(dir, "spacing.jsonl"), message("user", [{ type: "tool_result", content }]));
  const { stdout } = await convert("spacing.jsonl", "-o", "-");
  const lines = positionedLines(stdout).slice(-5);
  assert.deepEqual(lines.map((line) => line.text), ["Result", "  A  B", "x".repeat(83), "x".repeat(17), "END"]);
  // PDFKit emits no text for the blank line. Its gap is two line heights.
  const [, first, long, rest] = lines;
  assert.ok(Math.abs((first.y - long.y) - 2 * (long.y - rest.y)) < 0.001);
});

test("only tool results prefer whitespace, including masked errors in narrower boxes", async (t) => {
  const { dir, convert } = await fixture(t);
  const prefix = "  " + "a".repeat(65) + "  ";
  const input = prefix + "unchangedToolInput";
  const token = "ghp_" + "SyntheticMarker".repeat(2);
  // The error box fits 81 columns. The acute accent belongs to the last letter.
  const accented = "b".repeat(80) + "q\u0301";
  await writeFile(join(dir, "error.jsonl"), [
    message("assistant", [{ type: "tool_use", id: "t", name: "Bash", input }]),
    message("user", [{ type: "tool_result", tool_use_id: "t", is_error: true,
      content: prefix + token + "  " + accented + "\n" + accented + "tail" }]),
  ].join("\n"));
  const { stdout, stderr } = await convert("error.jsonl", "--redact", "-o", "-");
  assert.doesNotMatch(stderr.toString(), /SyntheticMarker|Unsupported characters/);
  const lines = pageLines(stdout);
  assert.deepEqual(lines.slice(lines.indexOf("Tool: Bash")), [
    "Tool: Bash", input.slice(0, 83), input.slice(83), "SYSTEM", "Result (error)",
    prefix, "[redacted:github-token]  ", accented, accented, "tail",
  ]);
});

test("generated filenames stay off stderr when the message contains unsupported text", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "lang.jsonl"), message("user", "PRIVATEMARK 東京 file \u00ad"));
  const { stdout, stderr } = await convert("lang.jsonl");
  const path = stdout.toString().trim();
  assert.match(basename(path), /PRIVATEMARK/);
  assert.doesNotMatch(stderr.toString(), /PRIVATEMARK|東京/);
  assert.equal(stderr.toString().match(/Unsupported characters/g)?.length, 1);
  assert.equal(pageLines(await readFile(path)).at(-1), "PRIVATEMARK ◊◊ file ◊");
});

test("partial imports warn before rendering and mark the PDF without losing valid turns", async (t) => {
  const { dir, convert } = await fixture(t);
  const first = message("user", "FIRSTMARK");
  const last = message("assistant", "LASTMARK");
  await writeFile(join(dir, "partial.jsonl"), [first, last].join("\n"));
  const clean = await convert("partial.jsonl", "-o", "-");
  assert.doesNotMatch(clean.stderr.toString() + pageText(clean.stdout), /Incomplete import/);

  const malformed = '{"type":"assistant","text":"HIDDENMARK"';
  const unknown = message("assistant", [{ type: "made_up", text: "HIDDENMARK" }]);
  for (const [lines, expected] of [
    [[first, malformed, last], /1 malformed line .*line 2/],
    [[first, last, malformed], /1 malformed line .*line 3/],
    [[first, unknown, last], /1 unsupported block .*line 2/],
    [[first, message("user", [null]), last], /1 unsupported block .*line 2/],
  ] as const) {
    await writeFile(join(dir, "partial.jsonl"), lines.join("\n"));
    const { stdout, stderr } = await convert("partial.jsonl", "-o", "-");
    const log = stderr.toString();
    assert.match(log, expected);
    assert.equal(log.match(/Incomplete import/g)?.length, 1);
    assert.ok(log.indexOf("Incomplete import") < log.indexOf("Rendering PDF"));
    assert.doesNotMatch(log, /HIDDENMARK|made_up|FIRSTMARK|LASTMARK|TypeError/);
    const text = pageText(stdout);
    assert.match(text, /Incomplete import.*USERFIRSTMARK.*ASSISTANTLASTMARK/);
    assert.doesNotMatch(text, /HIDDENMARK/);
  }
});

test("one bounded warning counts parent and enabled child losses only", async (t) => {
  const { dir, convert } = await fixture(t);
  const sub = join(dir, "first", "subagents");
  await mkdir(sub, { recursive: true });
  const mixed = message("assistant", [null, { type: "text", text: "CHILDMARK" }, { type: "unknown" }]);
  await writeFile(join(sub, "private.jsonl"), "\n" + mixed + "\n{bad");
  await writeFile(join(dir, "first.jsonl"), message("user", "PARENTMARK") + "\n{bad".repeat(100));
  const { stderr } = await convert("first.jsonl", "-o", "partial.pdf");
  const log = stderr.toString();
  assert.equal(log.match(/Incomplete import/g)?.length, 1);
  assert.match(log, /101 malformed lines and 2 unsupported blocks/);
  assert.match(log, /sub-agent 1 line 2/);
  const warning = log.split("\n").find((line) => line.includes("Incomplete import"))!;
  assert.doesNotMatch(warning, /private|unknown|bad/);
  assert.equal(warning.match(/line \d+/g)?.length, 5);
  assert.ok(warning.length < 250);
  assert.match(pageText(await readFile(join(dir, "partial.pdf"))), /Incomplete import.*PARENTMARK.*CHILDMARK/);

  const clean = [
    '{"type":"ai-title","aiTitle":"Demo"}', '{"type":"file-history-snapshot"}',
    '{"type":"progress"}', '{"type":"queue-operation"}', "",
    message("assistant", [{ type: "thinking", thinking: "THOUGHT" }]), message("user", "PARENTMARK"),
  ];
  await writeFile(join(dir, "first.jsonl"), clean.join("\n"));
  for (const flags of [["--no-subagents", "--no-thinking"], ["--subagents-mode=none", "--compact"]]) {
    const result = await convert("first.jsonl", ...flags, "-o", "-");
    const text = pageText(result.stdout);
    assert.match(text, /PARENTMARK/);
    assert.doesNotMatch(text + result.stderr.toString(), /Incomplete import|CHILDMARK|THOUGHT/);
  }
});

test("empty and filtered imports fail before writing to a file or stdout", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "keep.pdf"), "original");
  const thinking = message("assistant", [{ type: "thinking", thinking: "HIDDENMARK" }]);
  for (const [input, flags, reason] of [
    ['{"type":"ai-title","aiTitle":"HIDDENMARK"}', [], /No exportable turns/],
    ['{"type":"HIDDENMARK"', ["--agent", "claude-code"], /1 malformed line .*line 1/],
    [thinking, ["--compact"], /excluded by filters/],
    [thinking, ["--no-thinking"], /excluded by filters/],
  ] as const) {
    await writeFile(join(dir, "empty.jsonl"), input);
    for (const out of ["-", "new.pdf", "keep.pdf"]) {
      await assert.rejects(convert("empty.jsonl", ...flags, "-o", out), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 4);
        assert.equal(error.stdout.length, 0);
        assert.match(error.stderr.toString(), reason);
        assert.doesNotMatch(error.stderr.toString(), /Rendering|HIDDENMARK/);
        return true;
      });
    }
  }
  assert.equal(await readFile(join(dir, "keep.pdf"), "utf8"), "original");
  assert.deepEqual((await readdir(dir)).sort(), ["empty.jsonl", "first.jsonl", "keep.pdf", "second.jsonl"]);
});

test("a child with no readable turns cannot make an empty parent exportable", async (t) => {
  const { dir, convert } = await fixture(t);
  const sub = join(dir, "parent", "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(join(dir, "parent.jsonl"), '{"type":"ai-title","aiTitle":"Demo"}');
  await writeFile(join(sub, "child.jsonl"), "{broken");
  await assert.rejects(convert("parent.jsonl"), { code: 4 });
  await assert.rejects(convert("parent.jsonl", "--agent", "claude-code"), { code: 4 });
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith(".pdf")));
});

function unknownOption(command: "convert" | "list" | "review") {
  return (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout.length, 0);
    assert.equal(error.stderr.toString(), `Unknown option. Run jsonl-to-pdf ${command} --help for supported options.\n`);
    return true;
  };
}

test("unknown options stop explicit and implicit exports before any output", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const args of [
    ["convert", "first.jsonl", "--redcat", "-o", "-"],
    ["first.jsonl", "--no-thinkng", "--output", "private.pdf"],
    ["--no-subagent", "first.jsonl", "--output=-"],
    ["first.jsonl", "--outpt=private.pdf"],
    ["first.jsonl", "-x", "private.pdf"],
    ["convert", "--current", "--titles"],
    ["--json"],
    ["first.jsonl", "--file=second.jsonl"],
    ["first.jsonl", "--no-output"],
    ["first.jsonl", "--no-thinking=true"],
    ["first.jsonl", "--no-redact=false"],
    ["first.jsonl", "-x", "--help"],
  ]) {
    await assert.rejects(convert(...args), unknownOption("convert"), args.join(" "));
    assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
  }
});

for (const args of [
  ["convert", "first.jsonl", "second.jsonl", "-o", "pair.pdf"],
  ["second.jsonl", "first.jsonl", "-o", "reverse.pdf"],
  ["convert", "first.jsonl", "--current", "-o", "current.pdf"],
  ["convert", "first.jsonl", "-o", "left.pdf", "--output", "right.pdf"],
  ["convert", "-o", "-", "--", "first.jsonl", "second.jsonl"],
  ["convert", "first.jsonl", "-o", "fallback.pdf", "--output", "-"],
  ["first.jsonl", "missing.jsonl"],
  ["missing.jsonl", "--current"],
  ["convert", "--current=true", "-o", "-", "--", "first.jsonl"],
  ["--current", "--current"],
  ["--current", "--stdin"],
  ["first.jsonl", "--stdin", "-o", "-"],
  ["-", "--stdin"],
  ["first.jsonl", "--output", "right.pdf", "-o", "left.pdf"],
  ["first.jsonl", "--output=-", "-o=left.pdf"],
  ["first.jsonl", "-o=left.pdf", "-o", "left.pdf"],
  ["--output=keep.pdf", "--output=-", "--", "first.jsonl"],
  ["--current", "-o", "left.pdf", "--output=right.pdf"],
  ["--stdin", "-o", "left.pdf", "--output=right.pdf"],
  ["-o", "left.pdf", "--output=right.pdf"],
]) {
  test(`rejects ambiguous conversion before I/O (${args.join(" ")})`, async (t) => {
    const { dir, convert } = await fixture(t);
    await writeFile(join(dir, "keep.pdf"), "original");
    const snapshot = async () => {
      const names = (await readdir(dir)).sort();
      return Promise.all(names.map(async (name) => [name, await readFile(join(dir, name))]));
    };
    const before = await snapshot();
    await assert.rejects(convert(...args), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout.length, 0);
      assert.match(error.stderr.toString(), /^[^\n]*(?:one output|only input)[^\n]*\n$/i);
      assert.doesNotMatch(error.stderr.toString(), /\.jsonl|\.pdf|Same title|Parsing|Rendering/);
      return true;
    });
    assert.deepEqual(await snapshot(), before);
  });
}

test("incomplete values fail before discovery or unintended writes", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const args of [
    ["first.jsonl", "-o", "--redcat"],
    ["first.jsonl", "--output="],
    ["first.jsonl", "--agent", "--"],
    ["first.jsonl", "--thinking=fales"],
    ["first.jsonl", "--redact="],
    ["first.jsonl", "--subagents=yes"],
  ]) {
    await assert.rejects(convert(...args), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout.length, 0);
      assert.doesNotMatch(error.stderr.toString(), /first.jsonl|redcat|fales/);
      return true;
    });
    assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
  }
});

test("list rejects conversion flags and preserves JSON, titles and option termination", async (t) => {
  const { dir, convert } = await fixture(t);
  const project = join(projectsDir(dir), encodeProjectDir(join(dir, "demo")));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "demo.jsonl"), await readFile(join(dir, "first.jsonl")));
  for (const option of ["--redact", "--no-thinking", "-o"]) {
    await assert.rejects(convert("list", "--titles", "--json", option), unknownOption("list"));
    assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
  }
  const titled = await convert("list", "--titles", "--json");
  assert.equal(JSON.parse(titled.stdout.toString())[0].title, "Same title");
  const plain = await convert("list", "--json", "--", "--titles", "--redact", "--help");
  assert.equal(JSON.parse(plain.stdout.toString())[0].title, undefined);
});

async function terminal(dir: string, keys: string[], args: string[], status = 0, size = [100, 24], tz = process.env.TZ) {
  const preload = fileURLToPath(new URL("./picker-terminal.cjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--require", preload, "--import", loader, cli, ...args], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: { ...cliEnv(dir), TZ: tz,
      TERM: "xterm-256color", NO_COLOR: "1", PICKER_KEYS: JSON.stringify(keys), PICKER_SIZE: JSON.stringify(size) },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status);
  const stats: {
    prompts: { frame: string; reads: number; screens: string[][] }[];
    paths: string[]; peak: number; reads: number; raw: boolean;
  } = JSON.parse(await readFile(join(dir, "terminal.json"), "utf8"));
  assert.equal(stats.raw, false);
  return { ...stats, stdout: result.stdout, stderr: result.stderr };
}

async function addSession(project: string, id: string, title: string, marker: string, time: number) {
  const file = join(project, id + ".jsonl");
  await writeFile(file, [
    { type: "ai-title", aiTitle: title },
    { type: "user", sessionId: id, message: { role: "user", content: marker } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  await utimes(file, time, time);
}

const pick = ["--no-subagents", "--redact", "-o", "selected.pdf"];

const down = "\x1b[B", up = "\x1b[A";

function activeRow(screen: string[]) {
  const active = screen.filter((line) => line.includes("●"));
  assert.equal(active.length, 1, screen.join("\n"));
  return active[0];
}

async function yearEnd(t: TestContext) {
  const dir = await cliDirectory(t);
  const project = join(projectsDir(dir), encodeProjectDir(join(dir, "Calendar")));
  await mkdir(project);
  const midnight = Date.parse("2026-12-31T00:00:00Z") / 1000;
  await addSession(project, "before", "Previous", "BEFORE", midnight - 1);
  await addSession(project, "start", "Daily", "MORNING", midnight);
  await addSession(project, "end", "Daily", "EVENING", midnight + 86399);
  await addSession(project, "after", "Next", "AFTER", midnight + 86400);
  return { dir, project };
}

test("list filters the UTC modified day before reading titles and preserves JSON", async (t) => {
  const { dir, project } = await yearEnd(t);
  const day = "2026-12-31";
  const plain = await terminal(dir, [], ["list", "--json", day], 0, undefined, "America/Los_Angeles");
  assert.equal(plain.reads, 0);
  const rows = JSON.parse(plain.stdout);
  assert.deepEqual(rows.map((s: { modifiedAt: string }) => s.modifiedAt),
    ["2026-12-31T23:59:59.000Z", "2026-12-31T00:00:00.000Z"]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["filePath", "modifiedAt", "projectPath", "sessionId", "sizeBytes"]);
  const titled = await terminal(dir, [], ["list", day, "--titles", "--json"], 0, undefined, "Asia/Tokyo");
  assert.deepEqual(JSON.parse(titled.stdout), rows.map((s: object) => ({ ...s, title: "Daily" })));
  assert.deepEqual(titled.paths.sort(), ["end", "start"].map((id) => join(project, id + ".jsonl")));
  assert.equal(titled.reads, 2);
  const table = await terminal(dir, [], ["list", "--titles", day, "--", "--json", "--help"]);
  assert.match(table.stdout, /2026-12-31 23:59:59 UTC.*Daily/);
  assert.match(table.stdout, /2026-12-31 00:00:00 UTC.*Daily/);
  assert.doesNotMatch(table.stdout, /Previous|Next/);
});

test("list distinguishes an empty UTC day from an invalid or extra argument", async (t) => {
  const { dir } = await yearEnd(t);
  for (const day of ["2027-01-02", "2024-02-29"]) {
    const empty = await terminal(dir, [], ["list", "--titles", "--json", day]);
    assert.deepEqual(JSON.parse(empty.stdout), []);
    assert.equal(empty.reads, 0);
    assert.equal(empty.stderr, "");
  }
  const table = await terminal(dir, [], ["list", "2027-01-02"]);
  assert.equal(table.stdout, "");
  assert.match(table.stderr, /No sessions.*2027-01-02.*UTC/);
  for (const args of [["2027-02-29"], ["2026-04-31"], ["2026-1-01"], ["anything"], ["2026-12-31", "2027-01-01"]]) {
    const invalid = await terminal(dir, [], ["list", "--titles", "--json", ...args], 2);
    assert.equal(invalid.reads, 0);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /YYYY-MM-DD/);
    assert.match(invalid.stderr, /UTC/);
  }
  const help = await terminal(dir, [], ["list", "--help"]);
  assert.match(help.stdout, /YYYY-MM-DD/);
  assert.match(help.stdout, /UTC/);
});

test("picker retries UTC day searches without rereading and exports the selected same-title session", async (t) => {
  const { dir } = await yearEnd(t);
  const keys = ["\r", "2027-02-29\r", "2027-01-02\r", "2026-12-31\r", down + "\r"];
  const result = await terminal(dir, keys, pick, 0, [44, 5], "America/Los_Angeles");
  assert.deepEqual(result.prompts.map((p) => p.reads), [0, 4, 4, 4, 4]);
  assert.match(result.prompts[1].frame, /YYYY-MM-DD/);
  assert.match(result.prompts[1].frame, /UTC/);
  assert.match(result.stdout, /Invalid.*YYYY-MM-DD/);
  assert.match(result.stdout, /No matches/);
  assert.doesNotMatch(result.stdout + result.stderr, /2027-02-29|2027-01-02|Previous|Next/);
  const { frame, screens } = result.prompts[4];
  assert.equal(frame.match(/[●○]/g)?.length, 2);
  assert.match(activeRow(screens[0]), /Daily.*23:59:59 UTC/);
  assert.match(activeRow(screens[1]), /Daily.*00:00:00 UTC/);
  const pdf = await readFile(join(dir, "selected.pdf"));
  assert.equal(property(pdf, "Title"), "Daily");
  assert.deepEqual(pageLines(pdf).slice(-2), ["USER", "MORNING"]);
});

test("picker shows UTC times for long titles on a compact day lookup", async (t) => {
  const { dir, project } = await yearEnd(t);
  const time = Date.parse("2026-12-31T12:34:56Z") / 1000;
  await addSession(project, "midday", "Planning the next orchard tour", "MIDDAY", time);
  await addSession(project, "later", "Review 2026-12-31", "OFFDAY", time + 86400);
  const result = await terminal(dir, ["\r", "2026-12-31\r", down + "\r"],
    ["--no-subagents", "-o", "compact.pdf"], 0, [24, 4], "Asia/Tokyo");
  const screen = result.prompts[2].screens[1];
  assert.match(activeRow(screen), /tour.*12:34:56Z/);
  assert.match(screen.join("\n"), /23:59:59Z[\s\S]*00:00:00Z/);
  const pdf = await readFile(join(dir, "compact.pdf"));
  assert.equal(property(pdf, "Title"), "Planning the next orchard tour");
  assert.deepEqual(pageLines(pdf).slice(-2), ["USER", "MIDDAY"]);
});

test("picker keeps numeric IDs and date-like titles searchable as text", async (t) => {
  const { dir, project } = await yearEnd(t);
  await addSession(project, "20261234", "Plan 2027-02-29 and 2027-03-01", "NUMERIC", 1700000000);
  for (const query of ["2026", "2027-02-29", "2027-03-01"]) {
    const result = await terminal(dir, ["\r", query + "\r", "\x03"], pick, 130);
    assert.match(result.prompts[2].frame, /Plan 2027-02-29/);
    assert.equal(result.prompts[2].frame.match(/[●○]/g)?.length, 1);
    if (query === "2027-03-01") assert.match(result.stdout, /Showing title or ID matches/);
  }
});

for (const size of [[44, 12], [90, 24], [24, 4]]) {
  test(`picker keeps the selected project and filtered session visible at ${size.join("x")}`, async (t) => {
    const { dir } = await fixture(t);
    const projects = ["North", "South", "East", "West", "Hill", "Lake", "Dale", "Grove"];
    const names = ["Hazel", "Maple", "Aspen", "Birch", "Alder", "Cedar", "Rowan", "Apple"];
    const prefix = "Weekly review of the synthetic project with a long repeated prefix for the matching sessions on the orchard team ";
    const paths = projects.map((name) =>
      join(projectsDir(dir), encodeProjectDir(join(dir, "shared".repeat(12), name))));
    for (const [p, path] of paths.entries()) {
      await mkdir(path);
      const time = 1700000000 - p * 100;
      await addSession(path, "skip", "Another conversation", "WRONG", time);
      for (const [i, name] of names.entries()) {
        await addSession(path, "sample" + i, prefix + name, `ORCHARD${p}TREE${i}`, time - i - 1);
      }
    }

    for (const [arrows, steps] of [
      ["", [0]], [down, [0, 1]], [down.repeat(4) + up, [0, 1, 2, 3, 4, 3]], [up + down + up, [0, 7, 0, 7]],
    ] as const) {
      const move = arrows + "\r";
      const last = steps.at(-1)!;
      const pdf = last + ".pdf";
      const result = await terminal(dir, [move, "mAtChInG\r", move], ["--no-subagents", "-o", pdf], 0, size);
      assert.deepEqual(result.prompts.map((prompt) => prompt.reads), [0, 9, 9]);
      assert.ok(result.paths.every((path) => path.startsWith(paths[last])));
      const bytes = await readFile(join(dir, pdf));
      assert.equal(property(bytes, "Title"), prefix + names[last]);
      assert.deepEqual(pageLines(bytes).slice(-2), ["USER", `ORCHARD${last}TREE${last}`]);
      for (const [prompt, labels] of [[2, names], [0, projects]] as const) {
        const screens = result.prompts[prompt].screens;
        assert.equal(screens.length, steps.length);
        for (const [i, screen] of screens.entries()) {
          assert.ok(activeRow(screen).includes(labels[steps[i]]), screen.join("\n"));
        }
      }
    }
    for (const keys of [[up + "\x03"], ["\r", "matching\r", up + "\x03"]]) {
      const cancelled = await terminal(dir, keys, pick, 130, size);
      assert.equal(cancelled.reads, keys.length === 1 ? 0 : 9);
      assert.match(activeRow(cancelled.prompts.at(-1)!.screens.at(-1)!), keys.length === 1 ? /Grove/ : /Apple/);
      assert.match(cancelled.stdout, /Cancelled/);
      assert.ok(!(await readdir(dir)).includes("selected.pdf"));
    }
  });
}

test("picker distinguishes masked projects and identical masked rows after clipping", async (t) => {
  const { dir } = await fixture(t);
  const token = "ghp_" + "Synthetic".repeat(4);
  for (const p of [0, 1]) {
    const project = join(projectsDir(dir), encodeProjectDir(join(dir, token + p)));
    await mkdir(project);
    for (const i of [0, 1]) {
      await addSession(project, token + i, "Review ".repeat(12) + token + i, `BODY${p}ITEM${i}`, 1700000000 - p * 10 - i);
    }
  }
  const result = await terminal(dir, [down + "\r", token + "\r", "review\r", down + "\r"], pick, 0, [44, 12]);
  assert.doesNotMatch(result.stdout + result.stderr, /ghp_|Synthetic|BODY/);
  assert.match(result.stdout, /No matches/);
  for (const prompt of [result.prompts[0], result.prompts[3]]) {
    assert.match(activeRow(prompt.screens[0]), /#1/);
    assert.match(activeRow(prompt.screens[1]), /#2/);
  }
  const pdf = await readFile(join(dir, "selected.pdf"));
  assert.doesNotMatch(pageText(pdf), /ghp_|Synthetic/);
  assert.deepEqual(pageLines(pdf).slice(-2), ["USER", "BODY1ITEM1"]);
});

test("picker preserves wide characters and combining sequences in a short scrolling window", async (t) => {
  const { dir } = await fixture(t);
  const path = join(projectsDir(dir), encodeProjectDir(join(dir, "Orchard")));
  await mkdir(path);
  const names = ["楓🍁", "柳🌿", "桃🍑", "梨🍐"];
  for (const [i, name] of names.entries()) {
    await addSession(path, "tree" + i, "木e\u0301".repeat(32) + name, "TREE" + i, 1700000000 - i);
  }
  const tiny = await terminal(dir, ["\r", "\r", up + "\x03"], pick, 130, [12, 1]);
  assert.match(activeRow(tiny.prompts[2].screens[1]), /梨🍐$/);
  const result = await terminal(dir, ["\r", "木\r", down.repeat(3) + "\r", "n\r"],
    ["-o", "tree.pdf"], 0, [24, 3]);
  for (const [i, screen] of result.prompts[2].screens.entries()) {
    const row = activeRow(screen);
    assert.ok(row.endsWith(names[i]), row);
    assert.doesNotMatch(row, /�|e(?!\u0301)|…\u0301/);
  }
  assert.deepEqual(pageLines(await readFile(join(dir, "tree.pdf"))).slice(-2), ["USER", "TREE3"]);
});

test("picker disambiguates rows that collide only after shortening, even with the same ID tail", async (t) => {
  const { dir } = await fixture(t);
  const path = join(projectsDir(dir), encodeProjectDir(join(dir, "Orchard")));
  await mkdir(path);
  for (const [i, id] of ["east-12345678", "west-12345678"].entries()) {
    const title = "Planning ".repeat(6) + i + " shared".repeat(6);
    await addSession(path, id, title, "ITEM" + i, 1700000000 - i);
  }
  const result = await terminal(dir, ["\r", "\r", down + "\r"], pick, 0, [44, 12]);
  const screens = result.prompts[2].screens;
  assert.match(activeRow(screens[0]), /east/);
  assert.match(activeRow(screens[1]), /west/);
  assert.deepEqual(pageLines(await readFile(join(dir, "selected.pdf"))).slice(-2), ["USER", "ITEM1"]);
});

const snapshot = '{"type":"file-history-snapshot","messageId":"log"}\n';
const mixedPrefix = ["system", "file-history-snapshot", "progress", "queue-operation", "progress"]
  .map((type) => JSON.stringify({ type, sessionId: "demo" }) + "\n").join("");

function dialogue(id: string) {
  return message("user", "Weekly check " + id) + "\n" + message("assistant", "LASTMARK" + id);
}

function checkDialogue(pdf: Buffer, id: string) {
  assert.deepEqual(pageLines(pdf).slice(-4), ["USER", "Weekly check " + id, "ASSISTANT", "LASTMARK" + id]);
}

test("prefixed sessions export from files, stdout, the project picker and --current", async (t) => {
  const { dir, convert } = await fixture(t);
  // The child can inherit an 8.3 Windows temp path while realpath expands
  // the user directory. Use the spelling the CLI sees when it encodes cwd.
  const { stdout: childCwd } = await run(process.execPath, ["-p", "process.cwd()"], { cwd: dir, env: cliEnv(dir) });
  const project = join(projectsDir(dir), encodeProjectDir(childCwd.trimEnd()));
  await mkdir(project, { recursive: true });
  for (const n of [0, 4, 5, 12, "mixed"] as const) {
    const file = join(project, "pre" + n + ".jsonl");
    const source = (n === "mixed" ? mixedPrefix : snapshot.repeat(n)) + dialogue(String(n));
    await writeFile(file, source);
    const time = 1700000000 + (n === "mixed" ? 6 : n);
    await utimes(file, time, time);
    const out = "pre" + n + ".pdf";
    const { stderr } = await convert(file, "-o", out);
    assert.doesNotMatch(stderr.toString(), /Incomplete import/);
    checkDialogue(await readFile(join(dir, out)), String(n));
    assert.equal(await readFile(file, "utf8"), source);
  }

  const picked = await terminal(dir, ["\r", "pre12\r", "\r"], pick);
  assert.deepEqual(picked.prompts.map((p) => p.reads), [0, 5, 5]);
  assert.match(picked.prompts[2].frame, /Weekly check 12/);
  const pdf = await readFile(join(dir, "selected.pdf"));
  checkDialogue(pdf, "12");
  const current = await terminal(dir, [], ["--current", "-o", "current.pdf"]);
  assert.deepEqual(current.paths, [join(project, "pre12.jsonl")]);
  assert.equal(current.peak, 1); // The probe closed before the import opened the file.
  assert.deepEqual(await readFile(join(dir, "current.pdf")), pdf);
});

test("stdin replays the probe once, preserves warning locations and reads through the tail", async (t) => {
  const { dir, convert } = await fixture(t);
  const sub = join(dir, "stdin", "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, "child.jsonl"), message("user", "UNRELATED"));
  const source = mixedPrefix + "{PRIVATE\n" + message("user", "Weekly check Ș") + "\n" +
    snapshot.repeat(6000) + message("assistant", "LASTMARKȘ");
  await writeFile(join(dir, "copy.txt"), source);
  const file = await convert("copy.txt", "-o", "-");
  const pipe = convert("convert", "-", "-o", "-");
  pipe.child.stdin!.end(source);
  const { stdout, stderr } = await pipe;
  assert.deepEqual(stdout, file.stdout);
  checkDialogue(stdout, "Ș");
  assert.match(pageText(stdout), /Incomplete import.*turns: 2/);
  assert.match(stderr.toString(), /1 malformed line .*line 6/);
  assert.equal(stderr.toString().match(/Incomplete import/g)?.length, 1);
  assert.doesNotMatch(stderr.toString() + pageText(stdout), /PRIVATE|UNRELATED/);
});

function parseFailure(error: Error & { code: number; stdout: Buffer; stderr: Buffer }) {
  assert.equal(error.code, 4);
  assert.equal(error.stdout.length, 0);
  assert.match(error.stderr.toString(), /--agent claude-code/);
  assert.doesNotMatch(error.stderr.toString(), /Rendering|PRIVATE/);
  return true;
}

test("bookkeeping and unrelated JSONL cannot select Claude, even with plausible IDs and roles", async (t) => {
  const { dir, convert } = await fixture(t);
  const msg = { role: "user", content: "PRIVATE" };
  const unrelated = [
    { type: "event", sessionId: "demo", message: msg },
    { type: "user", message: msg },
    { type: "assistant", sessionId: "demo", message: msg },
    { type: "user", sessionId: 123, message: msg },
    { type: "user", sessionId: "demo" },
  ].map((row) => JSON.stringify(row)).join("\n");
  const metadata = '{"type":"ai-title","aiTitle":"PRIVATE"}\n' +
    '{"type":"permission-mode","permissionMode":"default"}\n' +
    '{"type":"attachment","attachment":{"type":"file","content":"PRIVATE"}}';
  for (const source of [snapshot.repeat(12), mixedPrefix, metadata, unrelated]) {
    await writeFile(join(dir, "claude-code.jsonl"), source);
    await assert.rejects(convert("claude-code.jsonl", "-o", "bad.pdf"), parseFailure);
    const pipe = convert("-", "-o", "-");
    pipe.child.stdin!.end(source);
    await assert.rejects(pipe, parseFailure);
  }
  await assert.rejects(convert("first.jsonl", "--agent", "constructor", "-o", "-"), parseFailure);
  await assert.rejects(convert("-", "--current", "-o", "-"), { code: 2 });
  await assert.rejects(convert("missing.jsonl", "-o", "-"), { code: 3 });
  assert.deepEqual((await readdir(dir)).sort(), ["claude-code.jsonl", "first.jsonl", "second.jsonl"]);
});

test("the 80-line limit counts blanks, malformed lines and nulls, and --agent bypasses it", async (t) => {
  const { dir, convert } = await fixture(t);
  const prefix = snapshot.repeat(77) + "\r\nnull\r\n";
  const source = prefix + dialogue("limit");
  await writeFile(join(dir, "boundary.jsonl"), source);
  checkDialogue((await convert("boundary.jsonl", "-o", "-")).stdout, "limit");
  const late = prefix + "{PRIVATE\r\n" + dialogue("limit");
  await writeFile(join(dir, "late.jsonl"), late);
  await assert.rejects(convert("late.jsonl", "-o", "bad.pdf"), parseFailure);
  const file = await convert("late.jsonl", "--agent=claude-code", "-o", "-");
  assert.match(file.stderr.toString(), /1 malformed line .*line 80/);
  checkDialogue(file.stdout, "limit");
  const forced = convert("--stdin", "--agent", "claude-code", "-o", "forced.pdf");
  forced.child.stdin!.end(late);
  await forced;
  assert.deepEqual(await readFile(join(dir, "forced.pdf")), file.stdout);
  assert.ok(!(await readdir(dir)).includes("bad.pdf"));
});

test("stdin rejects at either cap without waiting for a newline or EOF", async (t) => {
  const { convert } = await fixture(t);
  for (const prefix of ["\nnull\n{bad\n{}\n".repeat(20), "x".repeat(256 * 1024)]) {
    const pipe = convert("-", "-o", "-");
    pipe.child.stdin!.write(prefix);
    await assert.rejects(pipe, parseFailure);
  }
});

test("picker opens only the chosen project, filters without rereading and exports each duplicate", async (t) => {
  const { dir } = await fixture(t);
  const projects = [0, 1, 2].map((n) => join(projectsDir(dir), encodeProjectDir(join(dir, "Demo" + n))));
  for (const [n, project] of projects.entries()) {
    await mkdir(project, { recursive: true });
    for (let i = 0; i < 24; i++) {
      const id = String(i).padStart(3, "0");
      const title = i < 2 ? "Daily review" : i === 2 ? "Invoice followup" : "Topic " + id;
      await addSession(project, "sample" + id, title, "MARKER--P" + n + "-J" + id,
        1700000000 - n * 100 - (i < 2 ? 0 : 25 - i));
    }
  }
  const plain = await terminal(dir, [], ["list", "--json"]);
  const titled = await terminal(dir, [], ["list", "--titles", "--json"]);
  assert.equal(plain.reads, 0);
  assert.equal(titled.paths.length, 72);
  assert.deepEqual(JSON.parse(titled.stdout).map(({ title, ...rest }: { title?: string }) => {
    assert.ok(title);
    return rest;
  }), JSON.parse(plain.stdout));

  assert.equal((await terminal(dir, ["\x03"], pick, 130)).reads, 0);
  const retry = await terminal(dir, ["\x1b[B\r", "MARKER\r", "iNvOiCe\r", "\x03"], pick, 130);
  assert.deepEqual(retry.prompts.map((p) => p.reads), [0, 24, 24, 24]);
  assert.equal(retry.paths.length, 24);
  assert.ok(retry.paths.every((path) => path.startsWith(projects[1])));
  assert.ok(retry.peak <= 8);
  assert.match(retry.stdout, /No matches/);
  assert.match(retry.prompts[3].frame, /Invoice followup/);
  assert.equal(retry.prompts[3].frame.match(/[●○]/g)?.length, 1);
  const cancelFilter = await terminal(dir, ["\r", "\x03"], pick, 130);
  assert.equal(cancelFilter.reads, 24);
  const byId = await terminal(dir, ["\r", "PlE023\r", "\x03"], pick, 130);
  assert.match(byId.prompts[2].frame, /Topic 023/);
  assert.doesNotMatch(byId.prompts[2].frame, /Daily review/);

  for (const [i, arrow] of ["", "\x1b[B"].entries()) {
    const pdf = i + ".pdf";
    const flags = i ? ["--redact"] : [];
    const result = await terminal(dir, ["\r", "\r", arrow + "\r"], [...flags, "--no-subagents", "-o", pdf]);
    assert.doesNotMatch(result.stdout, /undefined/);
    assert.match(result.prompts[2].frame, /Daily review.*sample000.*\n.*Daily review.*sample001.*\n.*Topic 023/);
    assert.deepEqual(pageText(await readFile(join(dir, pdf))).match(/MARKER--P\d-J\d{3}/g), ["MARKER--P0-J00" + i]);
  }
});

for (const type of ["system", "progress"]) {
  test(`full exports ignore user-shaped ${type} records in titles, turns and bookmarks`, async (t) => {
    const { dir, convert } = await fixture(t);
    const content = (text: string) => type === "system" ? text : [{ type: "text", text }];
    const question = "Where is the gate?";
    const answer = "Beside the garden.";
    const source = [
      JSON.stringify({ type, sessionId: "synthetic", message: { role: "user", content: content("System header") } }),
      message("user", content(question)),
      message("assistant", content(answer)),
    ].join("\n");
    await writeFile(join(dir, "garden.jsonl"), source);
    for (const input of ["garden.jsonl", "-"]) {
      const run = convert("convert", input, "--toc", "-o", "-");
      if (input === "-") run.child.stdin!.end(source);
      const { stdout, stderr } = await run;
      assert.equal(property(stdout, "Title"), question);
      const [body] = checkContents(stdout, ["USER", "ASSISTANT"]);
      assert.equal(body.lines[0].text, question);
      assert.deepEqual(body.lines.slice(2, -1).map((line) => line.text), [
        "1. USER", question, "2. ASSISTANT", answer,
      ]);
      assert.doesNotMatch(pageText(stdout) + stderr, /System header|Incomplete import/);
    }
  });
}

test("listing, picker and PDF use the question after metadata and an automatic summary as the title", async (t) => {
  const { dir, convert } = await fixture(t);
  const project = join(projectsDir(dir), encodeProjectDir(dir));
  await mkdir(project);
  const file = join(project, "garden.jsonl");
  const question = "Where is the gate?";
  const recap = "The garden plan is ready.";
  await writeFile(file, [
    JSON.stringify({ type: "user", sessionId: "synthetic", isMeta: true,
      message: { role: "user", content: "Session header" } }),
    JSON.stringify({ type: "user", sessionId: "synthetic", isCompactSummary: true,
      message: { role: "user", content: [{ type: "text", text: recap }] } }),
    message("user", question),
  ].join("\n"));

  const listed = await convert("list", "--titles", "--json");
  assert.equal(JSON.parse(listed.stdout.toString())[0].title, question);
  const picked = await terminal(dir, ["\r", "\r", "\r"], ["--no-subagents"]);
  assert.ok(picked.prompts[2].frame.includes(question));
  assert.doesNotMatch(picked.stdout + picked.stderr, /garden plan|Session header/);
  const pdf = await readFile(join(dir, "Where_is_the_gate.pdf"));
  assert.equal(property(pdf, "Title"), question);
  assert.deepEqual(pageLines(pdf).slice(-4), ["AUTOMATIC SUMMARY", recap, "USER", question]);

  const { stdout } = await convert(file, "--toc", "-o", "-");
  const [body] = checkContents(stdout, ["AUTOMATIC SUMMARY", "USER"]);
  assert.equal(body.lines[0].text, question);
  assert.deepEqual(body.lines.slice(2, -1).map((line) => line.text), [
    "1. AUTOMATIC SUMMARY", recap, "2. USER", question,
  ]);
});

test("picker exports the session with the final title, even when another session used to have it", async (t) => {
  const { dir, convert } = await fixture(t);
  const project = join(projectsDir(dir), encodeProjectDir(join(dir, "Demo")));
  await mkdir(project, { recursive: true });
  const sessions = [
    ["alpha", "Rehearsal", "Harbor day"],
    ["bravo", "Harbor day", "Night shift"],
    ["charlie", "", "Late arrival"],
  ];
  const markers = (id: string) => Array.from({ length: 100 }, (_, i) => id + "MARK" + i);
  for (const [id, initial, final] of sessions) {
    const records = markers(id).map((text) => message("user", text));
    if (initial) records.unshift(JSON.stringify({ type: "ai-title", aiTitle: initial }));
    records.push(JSON.stringify({ type: "ai-title", aiTitle: final }));
    await writeFile(join(project, id + ".jsonl"), records.join("\r\n"));
  }

  const result = await terminal(dir, ["\r", "hARbor\r", "\r"], ["--no-subagents"]);
  const pdf = await readFile(join(dir, "Harbor_day.pdf"));
  const text = pageText(pdf);
  assert.deepEqual(text.match(/[a-z]+MARK\d+/g), markers("alpha"));
  assert.equal(property(pdf, "Title"), "Harbor day");
  assert.match(text, /^Harbor day/);
  assert.doesNotMatch(text, /Rehearsal|Night shift|Late arrival/);
  assert.match(result.prompts[2].frame, /Harbor day/);
  assert.equal(result.prompts[2].frame.match(/[●○]/g)?.length, 1);
  assert.deepEqual(result.prompts.map((p) => p.reads), [0, 3, 3]);

  const rows: { sessionId: string; title?: string }[] =
    JSON.parse((await convert("list", "--titles", "--json")).stdout.toString());
  for (const [id, , title] of sessions) {
    assert.equal(rows.find((row) => row.sessionId === id)?.title, title);
  }
  const table = (await convert("list", "--titles")).stdout.toString();
  assert.doesNotMatch(table, /Rehearsal|MARK/);
  for (const [, , title] of sessions) assert.ok(table.includes(title));

  const retry = await terminal(dir, ["\r", "Rehearsal\r", "alpha\r", "\r"], pick);
  assert.deepEqual(retry.prompts.map((p) => p.reads), [0, 3, 3, 3]);
  assert.match(retry.stdout, /No matches/);
  assert.match(retry.prompts[3].frame, /Harbor day/);
  assert.deepEqual(await readFile(join(dir, "selected.pdf")), pdf);
});

test("masked picker filenames follow a renamed session and fall back to its ID without user text", async (t) => {
  const { dir } = await fixture(t);
  const project = join(projectsDir(dir), encodeProjectDir(join(dir, "Demo")));
  await mkdir(project, { recursive: true });
  const token = "ghp_" + "Synthetic".repeat(4);
  const id = "stable-" + token;
  const path = join(project, id + ".jsonl");
  const title = (aiTitle: string) => JSON.stringify({ type: "ai-title", aiTitle });
  for (const renamed of [true, false]) {
    const records = [message("assistant", "BODYMARK")];
    if (renamed) records.push(title("Obsolete"), snapshot.repeat(90), title("Plan " + token));
    records.push(title(" \t "));
    await writeFile(path, records.join("\n"));
    const label = (renamed ? "Plan " : "stable-") + "[redacted:github-token]";
    const filename = (renamed ? "Plan_" : "stable-") + "[redactedgithub-token].pdf";
    const result = await terminal(dir, ["\r", token + "\r", "stable\r", "\r"], ["--no-subagents", "--redact"]);
    assert.match(result.stdout, /No matches/);
    assert.ok(result.prompts[3].frame.includes(label));
    const pdf = await readFile(join(dir, filename));
    const text = pageText(pdf);
    assert.equal(property(pdf, "Title"), label);
    assert.ok(text.startsWith(label));
    assert.match(text, /BODYMARK/);
    assert.doesNotMatch(result.stdout + result.stderr + text, /Obsolete|ghp_|Synthetic/);
  }
});

test("picker searches masked labels, distinguishes identical masks and keeps read errors private", async (t) => {
  const { dir } = await fixture(t);
  const project = join(projectsDir(dir), encodeProjectDir(join(dir, "Demo")));
  await mkdir(project, { recursive: true });
  const token = "ghp_" + "Synthetic".repeat(3);
  const titleToken = "ghp_" + "Example".repeat(4);
  for (const i of [0, 1]) {
    await addSession(project, token + i, "Report " + titleToken + i, "PRIVATE" + i, 1700000000);
  }
  await addSession(project, token + "-unreadable", "Hidden", "HIDDEN", 1699999999);
  const result = await terminal(dir, ["\r", token + "\r", titleToken + "\r", "report\r", "\x1b[B\r"], pick);
  assert.equal(result.stdout.match(/No matches/g)?.length, 2);
  assert.doesNotMatch(result.stdout + result.stderr, /ghp_|Synthetic|Example|PRIVATE/);
  const rows = result.prompts[4].frame.split("\n").filter((line) => line.includes("Report"));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /Report \[redacted:github-token\]/);
  assert.notEqual(rows[0].slice(5), rows[1].slice(5));
  assert.deepEqual(pageText(await readFile(join(dir, "selected.pdf"))).match(/PRIVATE\d/g), ["PRIVATE1"]);

  const failed = await terminal(dir, ["\r", "unreadable\r", "\r"], [...pick, "--agent", "claude-code"], 4);
  assert.match(failed.stderr, /Could not read the selected session/);
  assert.doesNotMatch(failed.stdout + failed.stderr, /ghp_|Synthetic|Hidden|HIDDEN/);
});

test("output aliases, inline values and option-like filenames keep their meaning", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "--help"), await readFile(join(dir, "first.jsonl")));
  await writeFile(join(dir, "-"), await readFile(join(dir, "first.jsonl")));
  await writeFile(join(dir, "--output=literal"), await readFile(join(dir, "first.jsonl")));
  for (const [expected, ...args] of [
    ["dash.pdf", "-o", "dash.pdf", "--", "-"],
    ["literal.pdf", "-o=literal.pdf", "--", "--output=literal"],
    ["file.pdf", "first.jsonl", "--current=false", "--no-stdin", "-o", "file.pdf"],
    ["short name.pdf", "first.jsonl", "-o", "short name.pdf"],
    ["long=name.pdf", "convert", "first.jsonl", "--output", "long=name.pdf"],
    ["--dark.pdf", "--agent=claude-code", "--subagents-mode=none", "--output=--dark.pdf", "--", "--help"],
  ]) {
    const { stdout } = await convert(...args);
    const path = join(dir, expected);
    assert.equal(await realpath(stdout.toString().trim()), await realpath(path));
    assertPdf(await readFile(path));
  }
});

test("help and version never start discovery or conversion", async (t) => {
  const { dir, convert } = await fixture(t);
  const ambiguous = ["convert", "first.jsonl", "second.jsonl", "-o", "a.pdf", "--output=b.pdf"];
  assert.match((await convert(...ambiguous, "--help")).stdout.toString(), /one input/i);
  assert.deepEqual((await convert(...ambiguous, "--version")).stdout, (await convert("--version")).stdout);
  for (const option of ["-h", "--help"]) {
    const help = (await convert(option)).stdout.toString();
    assert.match(help, /COMMANDS/);
    assert.match(help, /review.*Create a text-only PDF excerpt/);
    const reviewHelp = (await convert("review", option)).stdout.toString();
    assert.match(reviewHelp, /USAGE.*jsonl-to-pdf review/);
    assert.match(reviewHelp, /--output.*required/);
    assert.match(reviewHelp, /--turns.*A\.\.B/);
    assert.match(reviewHelp, /--only.*assistant.*user.*after --turns/i);
    assert.match(reviewHelp, /--toc.*table of contents.*page numbers.*bookmarks/);
    const convertHelp = (await convert("convert", option)).stdout.toString();
    assert.match(convertHelp, /--only.*user.*assistant.*Claude Code.*stdin/i);
    assert.match(convertHelp, /--toc.*table of contents.*page numbers.*bookmarks/);
    assert.match(convertHelp, /--output/);
    assert.match((await convert("list", option)).stdout.toString(), /--titles/);
  }
  for (const option of ["-v", "--version"]) {
    const { stdout } = await convert(option);
    assert.match(stdout.toString(), /^\d+\.\d+\.\d+\s*$/);
    assert.deepEqual((await convert("first.jsonl", option)).stdout, stdout);
    assert.deepEqual((await convert("list", option)).stdout, stdout);
  }
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
});

test("CLI sharing flags produce the same PDFs as omitting the private blocks at source", async (t) => {
  const { dir, convert } = await fixture(t);
  const render = async (thinking: boolean, child: boolean, ...flags: string[]) => {
    const id = child ? "first" : "second";
    const line = (marker: string) => JSON.stringify({
      type: "assistant", sessionId: id,
      message: { role: "assistant", content: [
        ...(thinking ? [{ type: "thinking", thinking: "Private " + marker }] : []),
        { type: "text", text: marker },
      ] },
    });
    const title = JSON.stringify({ type: "ai-title", aiTitle: "Synthetic session" });
    await writeFile(join(dir, id + ".jsonl"), title + "\n" + line("Answer"));
    if (child) {
      const sub = join(dir, id, "subagents");
      await mkdir(sub, { recursive: true });
      await writeFile(join(sub, "agent.jsonl"), line("Child"));
    }
    const { stdout } = await convert("convert", id + ".jsonl", ...flags, "-o", "-");
    assertPdf(stdout);
    return stdout;
  };
  // The renderer derives PDF metadata from the fixture, so byte comparison
  // covers both the compressed pages and the document info without a PDF parser.
  const full = await render(true, true);
  const noThinking = await render(false, true);
  const noChildren = await render(true, false);
  const answerOnly = await render(false, false);
  assert.ok(!full.equals(noThinking) && !full.equals(noChildren));
  assert.ok(!answerOnly.equals(noThinking) && !answerOnly.equals(noChildren));
  assert.ok((await render(true, true, "--no-thinking")).equals(noThinking));
  assert.ok((await render(true, true, "--compact")).equals(noThinking));
  assert.ok((await render(true, true, "--no-subagents")).equals(noChildren));
  assert.ok((await render(true, true, "--subagents-mode", "none")).equals(noChildren));
  assert.ok((await render(true, true, "--no-thinking", "--no-subagents", "--subagents-mode", "appendix")).equals(answerOnly));
  const appendix = await render(false, true, "--subagents-mode", "appendix");
  assert.ok(!appendix.equals(answerOnly));
  assert.ok((await render(true, true, "--no-thinking", "--subagents-mode", "appendix")).equals(appendix));
  await assert.rejects(convert("first.jsonl", "--subagents-mode", "off", "-o", "-"), { code: 2 });
});

test("redaction covers PDF metadata, pages, generated filename and progress messages", async (t) => {
  const { dir, convert } = await fixture(t);
  const marker = "ghp_" + "SyntheticMarker".repeat(2);
  const file = marker + ".jsonl";
  const session = (value: string) => [
    { type: "ai-title", aiTitle: "Review " + value },
    { type: "user", sessionId: "test", cwd: "/" + value, gitBranch: value,
      message: { role: "user", content: value } },
    { type: "assistant", message: { role: "assistant", model: value, content: "Done" } },
  ].map((line) => JSON.stringify(line)).join("\n");
  await writeFile(join(dir, file), session(marker));
  const { stdout, stderr } = await convert(file, "--redact");
  assert.ok(!stdout.includes(marker) && !stderr.includes(marker));
  const path = stdout.toString().trim();
  assert.match(basename(path), /redacted/);
  const result = await readFile(path);
  assertPdf(result);
  assert.ok(!result.includes(marker));
  await writeFile(join(dir, "control.jsonl"), session("[redacted:github-token]"));
  const control = await convert("control.jsonl", "--output=-");
  assert.ok(result.equals(control.stdout));
});

test("compact exports mask the whole Bearer value when a segment looks like an AWS secret", async (t) => {
  const { dir, convert } = await fixture(t);
  const token = "Bearer DemoHeader." + "TestMiddle".repeat(4) + ".DemoTail";
  const file = token + " input.jsonl";
  // The first message also supplies the cover, PDF title and generated filename.
  const session = (value: string) => message("user", `București ${value} Привет`);
  await writeFile(join(dir, file), session(token));
  const { stdout, stderr } = await convert("convert", file, "--redact", "--compact", "--no-subagents");
  assert.doesNotMatch(stdout.toString() + stderr.toString(), /DemoHeader|TestMiddle|DemoTail/);
  const path = stdout.toString().trim();
  assert.equal(basename(path), "București_[redactedbearer]_Привет.pdf");
  const pdf = await readFile(path);
  assert.match(pageText(pdf), /USERBucurești \[redacted:bearer\] Привет/);

  await writeFile(join(dir, "control.jsonl"), session("[redacted:bearer]"));
  const control = await convert("control.jsonl", "-o", "-");
  assert.ok(pdf.equals(control.stdout));
});

test("the documented stdout forms emit only PDF bytes and leave no file behind", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const options of [["-o", "-"], ["--output", "-"], ["--output=-"]]) {
    const { stdout, stderr } = await convert("convert", "first.jsonl", ...options);
    assertPdf(stdout);
    assert.match(stderr.toString(), /Rendering PDF/);
  }
  await assert.rejects(convert("first.jsonl", "-o"), { code: 2 });
  await assert.rejects(convert("convert", "-o", "-"), { code: 2 });
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
});

test("the printed path opens the new masked PDF through a directory link and ..", async (t) => {
  const { dir, convert } = await fixture(t);
  const child = join(dir, "reports", "child");
  await mkdir(child, { recursive: true });
  await symlink(child, join(dir, "linked"), "junction");

  // Windows collapses .. before traversing the junction. POSIX follows the link first.
  const other = process.platform === "win32" ? "reports/result.pdf" : "result.pdf";
  await convert("first.jsonl", "-o", other);
  const original = await readFile(join(dir, other));

  const token = "ghp_" + "SyntheticMarker".repeat(2);
  await writeFile(join(dir, "second.jsonl"), message("user", "SECOND " + token));
  const output = "linked/../result.pdf";
  const { stdout } = await convert("second.jsonl", "--redact", "-o", output);
  const reported = stdout.toString().trim();
  assert.ok(isAbsolute(reported));
  // join() would erase the traversal we want to check.
  assert.equal(await realpath(reported), await realpath(`${dir}/${output}`));
  const text = pageText(await readFile(reported));
  assert.match(text, /SECOND \[redacted:github-token\]/);
  assert.ok(!text.includes(token));
  assert.deepEqual(await readFile(join(dir, other)), original);
});

test("stdin keeps the requested directory alias when normalizing .. is safe", async (t) => {
  const { dir, convert } = await fixture(t);
  const reports = join(dir, "reports");
  await mkdir(join(reports, "child"), { recursive: true });
  await symlink(reports, join(dir, "linked"), "junction");
  const pipe = convert("--stdin", "--output", "linked/child/../stdin.pdf");
  pipe.child.stdin!.end(message("user", "FROMSTDIN"));
  const reported = (await pipe).stdout.toString().trim();
  assert.ok(isAbsolute(reported) && reported.endsWith(join("linked", "stdin.pdf")));
  assert.match(pageText(await readFile(reported)), /FROMSTDIN/);
});

test("a named export never overwrites a source, alias or existing PDF", async (t) => {
  const { dir, convert } = await fixture(t);
  const source = join(dir, "first.jsonl");
  const before = await readFile(source);
  await link(source, join(dir, "hardlink.pdf"));
  const paths = ["first.jsonl", "hardlink.pdf", "existing.pdf"];
  if (process.platform !== "win32") {
    await symlink(source, join(dir, "alias.pdf"));
    paths.push("alias.pdf");
  }
  await writeFile(join(dir, "existing.pdf"), "original PDF");
  for (const path of paths) {
    await assert.rejects(convert("first.jsonl", "-o", path), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr.toString(), /File already exists/);
      assert.equal(error.stdout.length, 0);
      return true;
    });
  }
  assert.deepEqual(await readFile(source), before);
  assert.equal(await readFile(join(dir, "existing.pdf"), "utf8"), "original PDF");
});

test("simultaneous same-title exports keep both PDFs and print their actual paths", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "Same_title.pdf"), "earlier export");
  const results = await Promise.all([convert("first.jsonl"), convert("second.jsonl")]);
  const paths = results.map(({ stdout }) => stdout.toString().trim()).sort();
  assert.deepEqual(paths.map((path) => basename(path)), ["Same_title-2.pdf", "Same_title-3.pdf"]);
  for (const file of paths) {
    assert.ok(isAbsolute(file));
    assert.equal(await realpath(file), await realpath(join(dir, basename(file))));
    assertPdf(await readFile(file));
  }
  assert.equal(await readFile(join(dir, "Same_title.pdf"), "utf8"), "earlier export");
});

test("a failed renderer leaves no partial output or staging directory", async (t) => {
  const { dir } = await fixture(t);
  await assert.rejects(writeExport(join(dir, "output.pdf"), "unused", async (path) => {
    await writeFile(path, "incomplete");
    throw new Error("render failed");
  }), /render failed/);
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
});

test("an invalid session timestamp cannot truncate an otherwise usable PDF", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "bad-time.jsonl"), JSON.stringify({
    type: "user", sessionId: "test", timestamp: "invalid", message: { role: "user", content: "ok" },
  }));
  await convert("bad-time.jsonl", "-o", "result.pdf");
  assertPdf(await readFile(join(dir, "result.pdf")));
});

// PDFKit writes these ASCII document properties as indirect string objects.
function property(pdf: Buffer, name: string) {
  const raw = pdf.toString("latin1");
  const ref = raw.match(new RegExp(`/${name} (\\d+) 0 R`));
  assert.ok(ref);
  const object = raw.match(new RegExp(`\n${ref[1]} 0 obj\n\\((.*)\\)\nendobj`));
  assert.ok(object);
  return object[1];
}

const execFileName = "SOURCEMARK.jsonl";
const execFlag = "--agent=codex-exec";
const execMessage = (id: unknown, text: unknown) =>
  JSON.stringify({ type: "item.completed", item: { type: "agent_message", id, text } });

function capture(...items: string[]) {
  return [
    '{"type":"thread.started","thread_id":"THREADMARK","cwd":"CWDMARK","title":"TITLEMARK"}',
    '{"type":"turn.started","timestamp":"2042-06-02T03:04:05Z","model":"MODELMARK"}',
    ...items,
    '{"type":"turn.completed","usage":{"input_tokens":1234567},"text":"ENDMARK"}',
  ].join("\n");
}

test("Codex visible prose keeps a heading marker with the first letters on the last line", async (t) => {
  const { convert } = await fixture(t);
  const result = convert("-", execFlag, "--toc", "-o", "-");
  result.child.stdin!.end(capture(execMessage("item", "row\n".repeat(44) + "## " + "Ж".repeat(59))));
  const { stdout } = await result;
  const body = checkContents(stdout, ["ASSISTANT"]);
  assert.equal(body.length, 2);
  assert.equal(body[0].lines.at(-2)!.text, "## " + "Ж".repeat(56));
  assert.deepEqual(body[1].lines.slice(0, -1).map((line) => line.text), ["ЖЖЖ"]);
});

test("--toc targets both short Codex messages on the same page within one turn", async (t) => {
  const { convert } = await fixture(t);
  const first = execMessage("IDMARK", "First");
  const result = convert("-", execFlag, "--toc", "-o", "-");
  result.child.stdin!.end(capture(first, '{"type":"item.completed","item":{"type":"reasoning","text":"HIDDEN"}}',
    first, execMessage("b", "Bearer " + "Fictional".repeat(3))));
  const { stdout } = await result;
  const body = checkContents(stdout, ["ASSISTANT"], 2);
  assert.equal(body.length, 1);
  assert.deepEqual(body[0].lines.slice(0, -1).map((l) => l.text), [
    "Assistant messages", "turns: 1", "1. ASSISTANT", "Message 1", "First", "Message 2", "[redacted:bearer]",
  ]);
  const [, , role, firstLabel, firstReply, secondLabel, secondReply] = body[0].lines;
  assert.ok(firstLabel.x > role.x && Math.abs(firstLabel.y - role.y) < 2);
  const { margin } = makeTheme(false).page;
  assert.deepEqual([role.x, firstReply.x, secondLabel.x, secondReply.x], [margin + 6, margin, margin, margin]);
  assert.doesNotMatch(pageText(stdout) + stdout.toString("latin1"), /HIDDEN|MARK|Fictional/);
});

test("Codex distinguishes a replayed reply on page 3 from an ordinary line break", async (t) => {
  const { dir, convert } = await fixture(t);
  const rows = Array.from({ length: 45 }, (_, i) => `Surveying row ${i + 1}.`);
  const reply = "Both trees are in bloom.";
  const second = execMessage("REPLYMARK", reply);
  await writeFile(join(dir, execFileName), capture(execMessage("first", rows.join("\n")), second, second));
  const joined = execMessage("single", [...rows, reply].join("\n"));
  for (const indexed of [false, true]) {
    const flags = [execFlag, ...(indexed ? ["--toc"] : []), "-o", "-"];
    const role = indexed ? "1. ASSISTANT" : "ASSISTANT";
    function bodyLines(pdf: Buffer, messages: number) {
      const pages = indexed ? checkContents(pdf, ["ASSISTANT"], messages) : pageLayout(pdf);
      return pages.map(({ lines }) => (indexed ? lines.slice(0, -1) : lines).map((l) => l.text));
    }
    const { stdout } = await convert(execFileName, ...flags);
    assert.deepEqual(bodyLines(stdout, 2), [
      ["Assistant messages", "turns: 1", role, "Message 1", ...rows],
      ["Message 2", reply],
    ]);
    assert.doesNotMatch(stdout.toString("latin1") + pageText(stdout), /MARK/);
    if (!indexed) assert.doesNotMatch(stdout.toString("latin1"), /\/Outlines|\/GoTo/);

    const pipe = convert("-", ...flags);
    pipe.child.stdin!.end(capture(joined, joined));
    assert.deepEqual(bodyLines((await pipe).stdout, 0), [
      ["Assistant messages", "turns: 1", role, ...rows], [reply],
    ]);
  }
});

test("Codex moves the message heading and bookmark with the first line when only the heading fits", async (t) => {
  const { convert } = await fixture(t);
  for (const count of [42, 43]) {
    const pipe = convert("-", execFlag, "--toc", "-o", "-");
    pipe.child.stdin!.end(capture(execMessage("first", Array(count).fill("Row").join("\n")), execMessage("next", "Done.")));
    const body = checkContents((await pipe).stdout, ["ASSISTANT"], 2);
    assert.equal(body.length, count === 42 ? 1 : 2);
    assert.deepEqual(body.at(-1)!.lines.slice(-3, -1).map((l) => l.text), ["Message 2", "Done."]);
  }
});

test("Codex indexes equal text from different IDs and counts messages before splitting fences", async (t) => {
  const { convert } = await fixture(t);
  const first = execMessage("first", "Same.");
  const pipe = convert("-", execFlag, "--toc", "-o", "-");
  pipe.child.stdin!.end(capture(first, execMessage("other", "Same."), first,
    execMessage("third", "Before\n```text\nOrchard\n```\nAfter")));
  const { stdout } = await pipe;
  const [page] = checkContents(stdout, ["ASSISTANT"], 3);
  assert.deepEqual(page.lines.slice(3, -1).map((l) => l.text), [
    "Message 1", "Same.", "Message 2", "Same.", "Message 3", "Before", "text", "Orchard", "After",
  ]);
});

test("Codex reserves enough index pages for one turn with many messages", async (t) => {
  const { convert } = await fixture(t);
  // Two columns hold 64 rows. The parent takes one of them.
  for (const count of [63, 64]) {
    const items = Array.from({ length: count }, (_, i) => execMessage("id" + i, "Row " + i));
    const pipe = convert("-", execFlag, "--toc", "-o", "-");
    pipe.child.stdin!.end(capture(...items, items[0]));
    const { stdout } = await pipe;
    const body = checkContents(stdout, ["ASSISTANT"], count);
    assert.equal(pageLines(stdout).filter((line) => line === "Table of contents").length, count === 63 ? 1 : 2);
    assert.deepEqual(body.at(-1)!.lines.slice(-3, -1).map((l) => l.text), [`Message ${count}`, `Row ${count - 1}`]);
  }
});

test("Claude Code text blocks stay under one heading even for a file named codex-exec", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "codex-exec.jsonl"), message("assistant", [
    { type: "text", text: "One" }, { type: "text", text: "Two" },
  ]));
  const { stdout } = await convert("codex-exec.jsonl", "--toc", "-o", "-");
  const [page] = checkContents(stdout, ["ASSISTANT"]);
  assert.deepEqual(page.lines.slice(-4, -1).map((l) => l.text), ["1. ASSISTANT", "One", "Two"]);
});

test("codex-exec exports only masked visible text across file/stdin and file/stdout", async (t) => {
  const { dir, convert } = await fixture(t);
  const first = execMessage("IDMARK", "Orchard " + "Bearer DemoHeader." + "TestMiddle".repeat(4) + ".DemoTail");
  const second = execMessage("b", "Two trees.");
  const source = capture(
    '{"type":"item.started","item":{"type":"agent_message","id":"b","text":"STARTMARK"}}',
    first,
    '{"type":"item.updated","item":{"type":"agent_message","id":"b","text":"UPDATEMARK"}}',
    ...["reasoning", "command_execution", "mcp_tool_call", "image", "user_message", "other"].map((type) =>
      JSON.stringify({ type: "item.completed", item: {
        type, id: "b", text: "ITEMMARK", result: JSON.parse(execMessage("x", "NESTEDMARK")), prompt: "PROMPTMARK",
      } })),
    second, first,
  );
  await writeFile(join(dir, execFileName), source);
  let reference: Buffer | undefined;
  for (const input of [execFileName, "-"]) {
    for (const output of ["-", input === "-" ? "pipe.pdf" : "file.pdf"]) {
      const result = convert("convert", input, "--agent", "codex-exec", "--no-redact", "-o", output);
      if (input === "-") result.child.stdin!.end(source);
      const { stdout, stderr } = await result;
      assert.doesNotMatch(stderr.toString(), /Incomplete import|MARK|Orchard|trees|Demo|TestMiddle/);
      if (output !== "-") assert.equal(await realpath(stdout.toString().trim()), await realpath(join(dir, output)));
      const pdf = output === "-" ? stdout : await readFile(join(dir, output));
      assert.deepEqual(pageLines(pdf), [
        "Assistant messages", "turns: 1", "ASSISTANT", "Message 1", "Orchard [redacted:bearer]", "Message 2", "Two trees.",
      ]);
      assert.doesNotMatch(pdf.toString("latin1"), /MARK|DemoHeader|TestMiddle|DemoTail|\/Subtype\s*\/Image/);
      assert.equal(property(pdf, "Title"), "Assistant messages");
      assert.equal(property(pdf, "CreationDate"), "D:19700101000000Z");
      for (const key of ["Author", "Producer", "Creator"]) assert.equal(property(pdf, key), "jsonl-to-pdf");
      reference ??= pdf;
      assert.ok(pdf.equals(reference));
    }
  }
  // Changing every source field except the masked messages must leave the entire PDF unchanged.
  const clean = convert("--stdin", execFlag, "--output=-");
  clean.child.stdin!.end([
    '{"type":"thread.started","thread_id":"clean"}', '{"type":"turn.started"}',
    execMessage("1", "Orchard [redacted:bearer]"), execMessage("2", "Two trees."), '{"type":"turn.completed"}',
  ].join("\r\n"));
  assert.ok((await clean).stdout.equals(reference!));
});

test("codex-exec warns in stderr and the PDF without guessing an untyped completion", async (t) => {
  const { convert } = await fixture(t);
  const pipe = convert("-", execFlag, "-o", "-");
  pipe.child.stdin!.end(capture(
    execMessage("m1", "First answer"),
    '{"type":"item.completed","item":{"id":"m2","text":"Second answer"}}',
    execMessage("m3", "Third answer"),
  ));
  const { stdout, stderr } = await pipe;
  const log = stderr.toString();
  assert.equal(log.match(/Incomplete import/g)?.length, 1);
  assert.match(log, /1 malformed line \(line 4\)/);
  assert.doesNotMatch(log, /MARK|m2|answer/);
  assert.deepEqual(pageLines(stdout), [
    "Incomplete import. Some content was skipped.", "Assistant messages", "turns: 1",
    "ASSISTANT", "Message 1", "First answer", "Message 2", "Third answer",
  ]);
});

test("codex-exec counts each damaged line once and bounds the incomplete import warning", async (t) => {
  const { convert } = await fixture(t);
  const pipe = convert("-", execFlag, "-o", "-");
  pipe.child.stdin!.end(capture(
    execMessage("a", "Ready"), "", "{BADMARK", execMessage(null, null), execMessage(" ", "IDMARK"),
    execMessage(3, "NUMBERMARK"), execMessage("b", []), execMessage("b", "  "),
    ...Array(20).fill(execMessage("c", { text: "NESTEDMARK" })), execMessage("b", "Done"),
  ));
  const { stdout, stderr } = await pipe;
  const log = stderr.toString();
  assert.equal(log.match(/Incomplete import/g)?.length, 1);
  assert.match(log, /26 malformed lines \(e.g. line 5, line 6, line 7, line 8, line 9\)/);
  assert.doesNotMatch(log + pageText(stdout), /MARK/);
  assert.match(pageText(stdout), /^Incomplete import.*ASSISTANTMessage 1ReadyMessage 2Done$/);
});

function safeFailure(code: number) {
  return (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
    assert.equal(error.code, code);
    assert.equal(error.stdout.length, 0);
    // Node 26 can warn about tsx's module.register() before the CLI runs.
    const diagnostic = error.stderr.toString().replace(/^\(node:\d+\) \[DEP0205\].*\n\(Use .*\n/, "");
    assert.match(diagnostic, /^[^\n]+\n$/);
    assert.doesNotMatch(error.stderr.toString(), /MARK|Incomplete import|Rendering|Parsing/);
    return true;
  };
}

test("codex-exec fails once before output, including late failures and mixed formats", async (t) => {
  const { dir, convert } = await fixture(t);
  const msg = execMessage("a", "MARK");
  const source = capture(msg);
  const cases = [
    source + '\n{BADMARK\n{"type":"error","message":"MARK"}\n{"type":"turn.failed"}',
    capture(msg, execMessage("a", "OTHERMARK")), capture(msg, message("user", "USERMARK")),
    capture(msg, '{"type":"item.completed"}', message("user", "USERMARK")),
    capture(execMessage("a", null), "{BADMARK"), source + "\n" + source, "Last message MARK",
  ];
  for (const [i, data] of cases.entries()) {
    await writeFile(join(dir, execFileName), data);
    await assert.rejects(convert(execFileName, execFlag, "-o", i % 2 ? "-" : "new.pdf"), safeFailure(4));
  }
  const pipe = convert("-", execFlag, "-o", "-");
  pipe.child.stdin!.end(cases[0]);
  await assert.rejects(pipe, safeFailure(4));
  assert.deepEqual((await readdir(dir)).sort(), [execFileName, "first.jsonl", "second.jsonl"]);
});

test("codex-exec requires an explicit source before discovery and stays out of auto-detection", async (t) => {
  const { dir, convert } = await fixture(t);
  assert.match((await convert("convert", "--help")).stdout.toString(), /--agent.*codex-exec/);
  const source = capture(execMessage("a", "MARK"));
  await writeFile(join(dir, execFileName), source);
  await assert.rejects(convert("convert", execFileName, execFlag, "--only=assistant"), safeFailure(2));
  for (const args of [
    [execFlag], [execFlag, "--current"], [execFlag, "--agent", "claude-code"],
    ["--agent", "claude-code", execFlag, "--current"], [execFlag, execFlag, execFileName],
    [execFlag, "--stdin", execFileName], [execFlag, execFileName, "first.jsonl"],
  ]) {
    const result = await terminal(dir, [], args, 2);
    assert.equal(result.reads, 0);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.prompts, []);
    assert.doesNotMatch(result.stderr, /MARK|\.claude|picker/);
  }
  await assert.rejects(convert(execFileName, "-o", "-"), parseFailure);
  const pipe = convert("-", "-o", "-");
  pipe.child.stdin!.end(source);
  await assert.rejects(pipe, parseFailure);
  await assert.rejects(convert("first.jsonl", execFlag, "-o", "-"), safeFailure(4));
  const claude = await convert("first.jsonl", "-o", "-");
  assert.ok(claude.stdout.equals((await convert("first.jsonl", "--agent=claude-code", "-o", "-")).stdout));
  for (const cmd of ["list", "review"] as const) await assert.rejects(convert(cmd, execFlag), unknownOption(cmd));
});

test("codex-exec keeps paths private and never replaces an existing destination", async (t) => {
  const { dir, convert } = await fixture(t);
  const source = capture(execMessage("a", "FILEMARK"));
  await writeFile(join(dir, execFileName), source);
  await writeFile(join(dir, "codex-exec.pdf"), "original");
  await link(join(dir, execFileName), join(dir, "ALIASMARK.pdf"));
  for (const out of [execFileName, "ALIASMARK.pdf", "codex-exec.pdf"]) {
    await assert.rejects(convert(execFileName, execFlag, "-o", out), safeFailure(2));
  }
  await assert.rejects(convert("MISSINGMARK.jsonl", execFlag), safeFailure(3));
  await assert.rejects(convert(execFileName, execFlag, "-o", join("MISSINGMARK", "out.pdf")), safeFailure(1));
  const { stdout, stderr } = await convert(execFileName, execFlag);
  assert.equal(basename(stdout.toString().trim()), "codex-exec-2.pdf");
  assert.doesNotMatch(stderr.toString(), /MARK/);
  assertPdf(await readFile(stdout.toString().trim()));
  assert.equal(await readFile(join(dir, execFileName), "utf8"), source);
  assert.equal(await readFile(join(dir, "codex-exec.pdf"), "utf8"), "original");
});

test("review keeps only masked parent dialogue in order, even alongside tools and images", async (t) => {
  const { dir, convert } = await fixture(t);
  const questionKey = "ghp_" + "SyntheticQuestion".repeat(2);
  const answerKey = "Bearer " + "SyntheticAnswer".repeat(2);
  // Generated solid green 16 x 10 PNG.
  const data = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAIAAAAy3EnLAAAAGklEQVR4nGOUW5jAQApgIkk1w6gG4gDtgxUAOAIBM3mxhpYAAAAASUVORK5CYII=";
  const text = (value: string) => ({ type: "text", text: value });
  const file = "FILEMARK.jsonl";
  await writeFile(join(dir, file), [
    { type: "ai-title", aiTitle: "TITLEMARK" },
    { type: "user", sessionId: "SESSIONMARK", cwd: "/CWDMARK", gitBranch: "BRANCHMARK",
      uuid: "UUIDMARK", timestamp: "2042-06-02T03:04:05Z",
      message: { role: "user", content: [
        text("Question " + questionKey),
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
      ] } },
    { type: "assistant", message: { role: "assistant", model: "MODELMARK", content: [
      { type: "thinking", thinking: "THINKMARK" },
      { type: "tool_use", id: "CALLMARK", name: "TOOLMARK", input: { command: "INPUTMARK" } },
      text("Checking"),
    ] } },
    { type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "CALLMARK", content: [text("RESULTMARK")] },
      text("Followup"),
    ] } },
    { type: "attachment", attachment: { type: "file", content: "ATTACHMARK" } },
    { type: "permission-mode", permissionMode: "PERMISSIONMARK" },
    { type: "system", message: { role: "user", content: "SYSTEMMARK" } },
    { type: "user", isMeta: true, message: { role: "user", content: "METAMARK" } },
    { type: "user", isCompactSummary: true, message: { role: "user", content: "SUMMARYMARK" } },
    { type: "assistant", isSidechain: true, message: { role: "assistant", content: "SIDEMARK" } },
    { type: "assistant", agentId: "AGENTMARK", message: { role: "assistant", content: "AGENTTEXTMARK" } },
    { type: "assistant", message: { role: "assistant", content: "Answer " + answerKey } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  const sub = join(dir, "FILEMARK", "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, "child.jsonl"), message("assistant", "CHILDMARK") + "\n{CHILDBADMARK");
  await writeFile(join(sub, "child.meta.json"), JSON.stringify({ description: "DESCMARK" }));

  const { stdout, stderr } = await convert("review", file, "-o", "chosen.pdf");
  assert.equal(stdout.length, 0);
  assert.match(stderr.toString(), /text.*filename.*before sharing/);
  assert.doesNotMatch(stderr.toString(), /Incomplete import|MARK|Question|Answer|ghp_|Bearer/);
  const pdf = await readFile(join(dir, "chosen.pdf"));
  assert.equal(pageText(pdf), "Conversation excerptturns: 4USERQuestion [redacted:github-token]" +
    "ASSISTANTCheckingUSERFollowupASSISTANTAnswer [redacted:bearer]");
  assert.equal(property(pdf, "Title"), "Conversation excerpt");
  assert.equal(property(pdf, "Author"), "jsonl-to-pdf");
  assert.equal(property(pdf, "CreationDate"), "D:19700101000000Z");
  assert.doesNotMatch(pdf.toString("latin1"), /MARK|ghp_|Bearer|\/Subtype\s*\/Image/);

  // No title, different file and only the intended text: even the PDF bytes should match.
  await writeFile(join(dir, "clean.jsonl"), [
    message("user", "Question [redacted:github-token]"), message("assistant", "Checking"),
    message("user", "Followup"), message("assistant", "Answer [redacted:bearer]"),
  ].join("\n"));
  await convert("review", "clean.jsonl", "--output=clean.pdf");
  assert.ok(pdf.equals(await readFile(join(dir, "clean.pdf"))));

  for (const [role, ...expected] of [
    ["user", "USER", "Question [redacted:github-token]", "USER", "Followup"],
    ["assistant", "ASSISTANT", "Checking", "ASSISTANT", "Answer [redacted:bearer]"],
  ]) {
    const output = role + ".pdf";
    await convert("review", file, "--only", role, "-o", output);
    const excerpt = await readFile(join(dir, output));
    assert.deepEqual(pageLines(excerpt), ["Conversation excerpt", "turns: 2", ...expected]);
    assert.equal(property(excerpt, "Title"), "Conversation excerpt");
    assert.doesNotMatch(excerpt.toString("latin1"), /MARK|ghp_|Bearer|\/Subtype\s*\/Image/);
  }

  const full = await convert("convert", file, "-o", "-");
  assert.match(full.stderr.toString(), /sub-agent 1 line 2/);
  assert.equal(property(full.stdout, "Title"), "TITLEMARK");
  assert.equal(property(full.stdout, "CreationDate"), "D:20420602030405Z");
  assert.match(full.stdout.toString("latin1"), /\/Subtype\s*\/Image/);
  const original = pageText(full.stdout);
  for (const marker of ["TITLEMARK", "CWDMARK", "BRANCHMARK", "MODELMARK", "THINKMARK", "TOOLMARK",
    "INPUTMARK", "RESULTMARK", "ATTACHMARK", "CHILDMARK", "DESCMARK", questionKey, answerKey]) {
    assert.ok(original.includes(marker), marker);
  }
});

test("review --turns exports just the middle two of six messages, including masking and neutral properties", async (t) => {
  const { dir, convert } = await fixture(t);
  const pair = [
    message("user", "Café or tea?"),
    message("assistant", "Чай. Bearer " + "Fictional".repeat(3)),
  ];
  await writeFile(join(dir, "SOURCEMARK.jsonl"), [
    '{"type":"ai-title","aiTitle":"TITLEMARK"}',
    message("user", "FIRSTMARK"), message("assistant", "SECONDMARK"),
    ...pair,
    message("user", "FIFTHMARK"), message("assistant", "SIXTHMARK"),
  ].join("\n"));
  await writeFile(join(dir, "pair.jsonl"), pair.join("\n"));
  const { stdout, stderr } = await convert("review", "SOURCEMARK.jsonl", "--turns", "3..4", "-o", "chosen.pdf");
  assert.equal(stdout.length, 0);
  assert.doesNotMatch(stderr.toString(), /MARK|Café|Чай|Fictional/);
  const pdf = await readFile(join(dir, "chosen.pdf"));
  assert.deepEqual(pageLines(pdf), [
    "Conversation excerpt", "turns: 2", "USER", "Café or tea?", "ASSISTANT", "Чай. [redacted:bearer]",
  ]);
  assert.equal(property(pdf, "Title"), "Conversation excerpt");
  assert.doesNotMatch(pdf.toString("latin1"), /MARK|Fictional/);
  await convert("review", "pair.jsonl", "-o", "pair.pdf");
  assert.ok(pdf.equals(await readFile(join(dir, "pair.pdf"))));
});

test("review --toc restarts at 1 without leaking hidden records or range offsets", async (t) => {
  const { dir, convert } = await fixture(t);
  const visible = "Чай. Bearer " + "Fictional".repeat(3);
  await writeFile(join(dir, "SOURCEMARK.jsonl"), [
    '{"type":"ai-title","aiTitle":"TITLEMARK"}', message("user", "BEFOREMARK"),
    message("user", " "), message("assistant", [{ type: "thinking", thinking: "THINKMARK" }]),
    message("assistant", [{ type: "text", text: visible }, task("a", "CALLMARK")]),
    message("user", [{ type: "tool_result", content: "RESULTMARK" }, { type: "text", text: "Thanks" }]),
    message("assistant", "AFTERMARK"),
  ].join("\n"));
  await child(join(dir, "SOURCEMARK"), "a", "CALLMARK", "CHILDMARK");
  const { stdout, stderr } = await convert("review", "SOURCEMARK.jsonl", "--toc", "--turns=2..3", "-o", "pair.pdf");
  assert.equal(stdout.length, 0);
  const pdf = await readFile(join(dir, "pair.pdf"));
  const body = checkContents(pdf, ["ASSISTANT", "USER"]);
  assert.equal(body.length, 1, "both excerpt bookmarks target headings on the same page");
  assert.equal(property(pdf, "Title"), "Conversation excerpt");
  assert.doesNotMatch(stderr.toString() + pdf.toString("latin1") + pageText(pdf), /MARK|Fictional/);
  assert.match(pageText(pdf), /Чай\. \[redacted:bearer\]/);
  await writeFile(join(dir, "clean.jsonl"), [message("assistant", visible), message("user", "Thanks")].join("\n"));
  await convert("review", "clean.jsonl", "--toc", "-o", "clean.pdf");
  assert.ok(pdf.equals(await readFile(join(dir, "clean.pdf"))));
});

test("review --only counts both roles before filtering and lays out just the selected text", async (t) => {
  const { dir, convert } = await fixture(t);
  const first = message("assistant", [
    { type: "text", text: "First" }, task("a", "CALLMARK"),
    { type: "text", text: "Line\n".repeat(55) + "Bearer " + "Fictional".repeat(3) },
  ]);
  const second = message("assistant", "Second");
  await writeFile(join(dir, "mixed.jsonl"), [
    message("assistant", "BEFOREMARK"), message("user", " "), first, second,
    message("assistant", [{ type: "thinking", thinking: "THINKMARK" }]),
    // Enough excluded headings to require an extra contents page if filtered too late.
    ...Array(70).fill(message("user", "HIDDENMARK 🥝")),
    message("assistant", "AFTERMARK"),
  ].join("\n"));
  const { stdout, stderr } = await convert("review", "--only=assistant", "mixed.jsonl",
    "--turns", "2..73", "--toc", "-o", "answers.pdf");
  assert.equal(stdout.length, 0);
  const pdf = await readFile(join(dir, "answers.pdf"));
  const body = checkContents(pdf, ["ASSISTANT", "ASSISTANT"]);
  assert.equal(body.length, 2);
  assert.deepEqual(body[0].lines.slice(0, 4).map((line) => line.text),
    ["Conversation excerpt", "turns: 2", "1. ASSISTANT", "First"]);
  assert.match(pageText(pdf), /\[redacted:bearer\].*2\. ASSISTANTSecond/);
  assert.doesNotMatch(stderr.toString() + pageText(pdf), /MARK|Fictional|Unsupported characters/);
  await writeFile(join(dir, "clean.jsonl"), [first, second].join("\n"));
  await convert("review", "clean.jsonl", "--toc", "-o", "clean.pdf");
  assert.ok(pdf.equals(await readFile(join(dir, "clean.pdf"))));
});

test("review --only rejects bad options and empty or unreliable selections before output", async (t) => {
  const { dir, convert } = await fixture(t);
  const file = "SOURCEMARK.jsonl";
  const keep = "KEEPMARK.pdf";
  const pair = [message("user", "PROMPTMARK"), message("assistant", "REPLYMARK")].join("\n");
  await writeFile(join(dir, file), pair);
  await writeFile(join(dir, keep), "original");
  const before = (await readdir(dir)).sort();
  async function reject(code: number, diagnostic: RegExp, ...args: string[]) {
    await assert.rejects(convert("review", ...args), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, code);
      assert.equal(error.stdout.length, 0);
      assert.match(error.stderr.toString(), diagnostic);
      assert.doesNotMatch(error.stderr.toString(), /MARK/);
      return true;
    }, args.join(" "));
  }
  for (const flag of ["--only", "--only="]) {
    await reject(2, /Missing option value/, "MISSINGMARK.jsonl", flag, "-o", keep);
  }
  for (const role of ["system", "USER", "user,assistant", "BADMARK"]) {
    await reject(2, /--only assistant or --only user/, "MISSINGMARK.jsonl", "--only", role, "-o", keep);
  }
  for (const role of ["user", "assistant"]) {
    await reject(2, /--only once/, file, "--only=user", "--only", role, "-o", keep);
  }
  await reject(2, /visible message count \(2\)/, file, "--only=user", "--turns=1..3", "-o", keep);
  await reject(2, /already exists/, file, "--only=user", "-o", keep);
  await reject(4, /No user text/, file, "--turns=2..2", "--only=user", "--toc", "-o", keep);
  await reject(4, /No assistant text/, "first.jsonl", "--only=assistant", "-o", "empty.pdf");
  await writeFile(join(dir, file), pair + "\n{BADMARK");
  await reject(4, /Cannot select --turns/, file, "--only=user", "--turns=1..1", "-o", keep);
  await writeFile(join(dir, file), pair + "\n" + message("assistant", [{ type: "unknown" }]));
  await reject(4, /Cannot select --turns/, file, "--only=user", "--turns=1..1", "-o", "partial.pdf");
  await assert.rejects(convert("list", "--only=user"), unknownOption("list"));
  assert.deepEqual((await readdir(dir)).sort(), before);
  assert.equal(await readFile(join(dir, keep), "utf8"), "original");

  const { stderr } = await convert("review", file, "--only=user", "-o", "partial.pdf");
  assert.match(stderr.toString(), /Incomplete import.*1 unsupported block/);
  assert.deepEqual(pageLines(await readFile(join(dir, "partial.pdf"))), [
    "Incomplete import. Some content was skipped.", "Conversation excerpt", "turns: 1", "USER", "PROMPTMARK",
  ]);
});

test("review --turns counts visible headings, skipping blank and excluded records without pairing roles", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "--sample.jsonl"), [
    "", "  ", message("user", "  "), message("assistant", [{ type: "thinking", thinking: "THINKMARK" }]),
    message("assistant", [
      { type: "text", text: "One" }, task("a", "CALLMARK"), { type: "text", text: "Two" },
    ]),
    message("user", [{ type: "tool_result", content: "RESULTMARK" }]),
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"METAMARK"}}',
    message("assistant", "Three"), message("assistant", "Four"), message("user", "Five"),
  ].join("\r\n"));
  const sub = join(dir, "--sample", "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(join(sub, "child.jsonl"), "{CHILDMARK");
  for (const [range, ...expected] of [
    ["1..1", "turns: 1", "ASSISTANT", "One", "Two"],
    ["2..3", "turns: 2", "ASSISTANT", "Three", "ASSISTANT", "Four"],
    ["4..4", "turns: 1", "USER", "Five"],
  ]) {
    const output = range + ".pdf";
    const { stdout, stderr } = await convert("review", "--turns=" + range, "-o", output, "--", "--sample.jsonl");
    assert.equal(stdout.length, 0);
    assert.doesNotMatch(stderr.toString(), /MARK|Incomplete import/);
    assert.deepEqual(pageLines(await readFile(join(dir, output))), ["Conversation excerpt", ...expected]);
  }
});

test("review --turns rejects invalid ranges before input and never publishes an uncertain selection", async (t) => {
  const { dir, convert } = await fixture(t);
  const file = "SOURCEMARK.jsonl";
  const text = message("user", "TEXTMARK");
  await writeFile(join(dir, file), text);
  await writeFile(join(dir, "KEEPMARK.pdf"), "original");
  const before = (await readdir(dir)).sort();
  async function reject(code: number, ...args: string[]) {
    const result = convert(...args);
    if (args[1] === "-" || args[1] === "--stdin") result.child.stdin!.end(text);
    await assert.rejects(result, (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, code);
      assert.equal(error.stdout.length, 0);
      assert.doesNotMatch(error.stderr.toString(), /MARK/);
      return true;
    }, args.join(" "));
    assert.deepEqual((await readdir(dir)).sort(), before);
    assert.equal(await readFile(join(dir, "KEEPMARK.pdf"), "utf8"), "original");
  }

  for (const flags of [
    ["--turns"], ["--turns="], ["--turns", "1..1", "--turns=1..1"],
    ...["BADMARK", "1", "..2", "1..", "1..2,4..5", "1...2", " 1..2", "0..1", "01..2", "-1..2",
      "2..1", "1..2.5", "1..2e2", "1..9007199254740992"].map((range) => ["--turns=" + range]),
  ]) {
    await reject(2, "review", "MISSINGMARK.jsonl", ...flags, "-o", "new.pdf");
  }
  await reject(2, "convert", file, "--turns=1..1", "-o", "new.pdf");
  await reject(2, "list", "--turns=1..1");
  await reject(2, "review", "-", "--turns=1..1", "-o", "new.pdf");
  await reject(2, "review", "--stdin", "--turns=1..1", "-o", "new.pdf");
  await reject(2, "review", file, "--turns=1..1", "-o", "-");
  await reject(2, "review", file, "--turns=1..1", "-o", "KEEPMARK.pdf");
  await reject(2, "review", file, "--turns=1..2", "-o", "new.pdf");
  await reject(2, "review", "MISSINGMARK.jsonl", "--toc=BADMARK", "-o", "new.pdf");
  await reject(2, "convert", "MISSINGMARK.jsonl", "--toc", "--toc", "-o", "-");
  await reject(2, "list", "--toc");
  await reject(2, "review", file, "--toc", "-o", "KEEPMARK.pdf");
  await reject(2, "review", file, "--toc", "--turns=1..2", "-o", "new.pdf");
  for (const source of [
    "", message("user", " "), "{BADMARK\n" + text + "\n" + text,
    text + "\n" + message("assistant", [{ type: "unknown", text: "BLOCKMARK" }]),
  ]) {
    await writeFile(join(dir, file), source);
    await reject(4, "review", file, "--turns=1..1", "-o", "new.pdf");
    await reject(4, "review", file, "--toc", "--turns=1..1", "-o", "new.pdf");
    await reject(4, "review", file, "--turns=1..2", "-o", "KEEPMARK.pdf");
  }
});

test("review reports lost input without disclosing lines, and rejects an empty excerpt", async (t) => {
  const { dir, convert } = await fixture(t);
  await writeFile(join(dir, "--help"), [
    message("user", "Question"), "{BROKENMARK",
    message("assistant", [{ type: "unknown", text: "UNKNOWNMARK" }, { type: "text", text: "Answer" }]),
  ].join("\n"));
  const { stderr } = await convert("review", "--output", "partial.pdf", "--", "--help");
  assert.match(stderr.toString(), /1 malformed line and 1 unsupported block \(line 2, line 3\)/);
  assert.doesNotMatch(stderr.toString(), /MARK|Question|Answer/);
  const text = pageText(await readFile(join(dir, "partial.pdf")));
  assert.match(text, /Incomplete import.*Conversation excerpt.*USERQuestionASSISTANTAnswer/);
  assert.doesNotMatch(text, /MARK/);

  const indexed = await convert("review", "--toc", "-o", "indexed.pdf", "--", "--help");
  assert.equal(indexed.stderr.toString().match(/Incomplete import/g)?.length, 1);
  const pdf = await readFile(join(dir, "indexed.pdf"));
  const body = checkContents(pdf, ["USER", "ASSISTANT"]);
  assert.equal(body[0].lines[0].text, "Incomplete import. Some content was skipped.");
  assert.ok(pageLayout(pdf)[0].lines.some((line) => line.text === "Incomplete import"));
  assert.doesNotMatch(pageText(pdf) + indexed.stderr.toString(), /MARK/);

  await writeFile(join(dir, "EMPTYMARK.jsonl"), [
    message("user", "  "), message("assistant", [{ type: "thinking", thinking: "THINKMARK" }]),
    message("user", [{ type: "tool_result", content: "RESULTMARK" }]), "{TRUNCATEDMARK",
  ].join("\n"));
  await assert.rejects(convert("review", "EMPTYMARK.jsonl", "-o", "empty.pdf"),
    (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 4);
      assert.equal(error.stdout.length, 0);
      assert.match(error.stderr.toString(), /1 malformed line \(line 4\).*\nNo user or assistant text/);
      assert.doesNotMatch(error.stderr.toString(), /MARK/);
      return true;
    });
  assert.deepEqual((await readdir(dir)).sort(), [
    "--help", "EMPTYMARK.jsonl", "first.jsonl", "indexed.pdf", "partial.pdf", "second.jsonl",
  ]);
});

test("review requires one explicit input and one new file without fallback or path disclosure", async (t) => {
  const { dir, convert } = await fixture(t);
  const file = "SOURCEMARK.jsonl";
  const source = await readFile(join(dir, "first.jsonl"));
  await writeFile(join(dir, file), source);
  await link(join(dir, file), join(dir, "ALIASMARK.pdf"));
  await writeFile(join(dir, "KEEPMARK.pdf"), "original");
  const before = await readdir(dir);
  for (const args of [
    ["review"], ["review", "-o", "out.pdf"], ["review", file], ["review", file, "-o", "-"],
    ["review", file, "--output="], ["review", file, "--output=-"],
    ["review", file, "second.jsonl", "-o", "out.pdf"],
    ["review", file, "-o", "out.pdf", "--output=other.pdf"],
    ["review", file, "--current", "-o", "out.pdf"], ["review", file, "--no-redact", "-o", "out.pdf"],
    ["convert", file, "--review", "-o", "out.pdf"],
    ["review", file, "-o", file], ["review", file, "-o", "ALIASMARK.pdf"], ["review", file, "-o", "KEEPMARK.pdf"],
  ]) {
    await assert.rejects(convert(...args), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout.length, 0);
      assert.doesNotMatch(error.stderr.toString(), /MARK|Same title/);
      return true;
    }, args.join(" "));
  }
  assert.deepEqual(await readFile(join(dir, file)), source);
  assert.equal(await readFile(join(dir, "KEEPMARK.pdf"), "utf8"), "original");
  assert.deepEqual((await readdir(dir)).sort(), before.sort());
});

function tool(id: string, name: string, input = "") {
  return { type: "tool_use", id, name, input };
}

function result(tool_use_id: string, content: string, is_error = false) {
  return { type: "tool_result", tool_use_id, content, is_error };
}

for (const flags of [[], ["--redact", "--compact"], ["--redact", "--toc", "--exclude-tool=Edit"]]) {
  test(`full PDFs link parallel reads in completion order (${flags.join(" ") || "default"})`, async (t) => {
    const { dir, convert } = await fixture(t);
    // Both IDs have the same display mask. Swap only the result references.
    const maple = "ghp_" + "A".repeat(26);
    const oak = "ghp_" + "B".repeat(26);
    const excluded = flags.includes("--exclude-tool=Edit");
    for (const reversed of [true, false]) {
      await writeFile(join(dir, "trees.jsonl"), [
        message("assistant", [
          tool(maple, "Read", "maple.csv"), ...(excluded ? [tool("hidden", "Edit", "DROP")] : []),
          tool(oak, "Read", "oak.csv"),
        ]),
        message("user", [
          result(reversed ? oak : maple, "Twelve"), ...(excluded ? [result("hidden", "DROP")] : []),
          result(reversed ? maple : oak, "Thirty-four"),
        ]),
      ].join("\n"));
      const { stdout, stderr } = await convert("trees.jsonl", ...flags, "-o", "-");
      const toc = flags.includes("--toc");
      const pages = toc ? checkContents(stdout, ["ASSISTANT", "SYSTEM"]) : pageLayout(stdout);
      const lines = pages.flatMap((page) => page.lines.map((l) => l.text));
      assert.doesNotMatch(lines.join("") + stdout.toString("latin1") + stderr, /ghp_|DROP|redacted:/);
      assert.deepEqual(lines.slice(lines.indexOf(toc ? "1. ASSISTANT" : "ASSISTANT")), [
        toc ? "1. ASSISTANT" : "ASSISTANT",
        "Tool: Read · #1", "maple.csv", "Tool: Read · #2", "oak.csv",
        toc ? "2. SYSTEM" : "SYSTEM",
        reversed ? "Result · #2" : "Result · #1", "Twelve",
        reversed ? "Result · #1" : "Result · #2", "Thirty-four",
        ...(toc ? ["Page 2 of 2"] : []),
      ]);
    }
  });
}

test("full PDFs leave uncertain references plain without losing independent matches", async (t) => {
  const { convert } = await fixture(t);
  const pipe = convert("-", "--redact", "-o", "-");
  pipe.child.stdin!.end([
    message("user", [result("b", "Early"), result("unknown", "Orphan")]),
    message("assistant", [
      tool("a", "Read", "First"), tool("duplicate", "Read"), tool("b", "Read", "Second"),
      tool(" ", "Legacy"), tool("conflict", "Search"),
    ]),
    message("user", [
      result("duplicate", "Ambiguous"), result("a", "OK"), result(" ", "Blank"),
      result("conflict", "Initially plausible"), result("b", "Retry", true),
    ]),
    message("assistant", [tool("duplicate", "Write")]),
    JSON.stringify({ type: "user", sessionId: "other", message: { role: "user", content: [
      result("conflict", "Different session"),
    ] } }),
  ].join("\n"));
  const { stdout } = await pipe;
  assert.deepEqual(pageLines(stdout).slice(2), [
    "SYSTEM", "Result · #2", "Early", "Result", "Orphan",
    "ASSISTANT", "Tool: Read · #1", "First", "Tool: Read", "Tool: Read · #2", "Second",
    "Tool: Legacy", "Tool: Search", "SYSTEM", "Result", "Ambiguous", "Result · #1", "OK",
    "Result", "Blank", "Result", "Initially plausible", "Result (error) · #2", "Retry",
    "ASSISTANT", "Tool: Write", "SYSTEM", "Result", "Different session",
  ]);
});

test("full PDFs resolve reused IDs only within each transcript", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "trees");
  await writeFile(parent + ".jsonl", [
    message("assistant", [tool("shared", "Read"), { ...tool("launcher", "Task"), input: { description: "Inspect" } }]),
    message("user", [result("shared", "Parent"), result("child", "Orphan")]),
  ].join("\n"));
  await childTranscript(parent, "branch", "Inspect",
    message("assistant", [tool("child", "List"), tool("shared", "Read")]),
    message("user", [result("shared", "Child"), result("child", "Files"), result("launcher", "Unmatched")]),
  );
  const child = [
    "Tool: List · #1", "Tool: Read · #2", "Result · #2", "Child", "Result · #1", "Files", "Result", "Unmatched",
  ];
  const results = ["Result · #1", "Parent", "Result", "Orphan"];
  for (const mode of ["inline", "appendix"]) {
    const { stdout } = await convert("trees.jsonl", "--subagents-mode", mode, "--toc", "-o", "-");
    const pages = checkContents(stdout, ["ASSISTANT", "SYSTEM"]);
    const lines = pages.flatMap((p) => p.lines.map((l) => l.text));
    assert.deepEqual(lines.filter((l) => /^(Tool:|Result|Parent|Orphan|Child|Files|Unmatched)/.test(l)), [
      "Tool: Read · #1", "Tool: Task · #2", ...(mode === "inline" ? [...child, ...results] : [...results, ...child]),
    ]);
  }
});

test("mixed user messages number visible role changes after tool exclusion", async (t) => {
  const { dir, convert } = await fixture(t);
  const text = (value: string) => ({ type: "text", text: value });
  await writeFile(join(dir, "mixed.jsonl"), [
    message("user", "Start"),
    message("assistant", [text("Checking"), tool("a", "Read"), tool("b", "Find")]),
    message("user", [
      text("Before"), result("a", "First"), text("Between"), result("b", "Second", true), text("After"),
    ]),
  ].join("\n"));
  const flags = ["--toc", "-o", "-"];
  const full = await convert("mixed.jsonl", ...flags);
  const roles = ["USER", "ASSISTANT", "USER", "SYSTEM", "USER", "SYSTEM", "USER"];
  const body = checkContents(full.stdout, roles);
  assert.deepEqual(body[0].lines.slice(2, -1).map((l) => l.text), [
    "1. USER", "Start", "2. ASSISTANT", "Checking", "Tool: Read · #1", "Tool: Find · #2",
    "3. USER", "Before", "4. SYSTEM", "Result · #1", "First", "5. USER", "Between",
    "6. SYSTEM", "Result (error) · #2", "Second", "7. USER", "After",
  ]);
  const partial = await convert("mixed.jsonl", "--exclude-tool=Read", ...flags);
  checkContents(partial.stdout, ["USER", "ASSISTANT", "USER", "SYSTEM", "USER"]);
  assert.match(pageText(partial.stdout), /turns: 5.*3\. USERBeforeBetween4\. SYSTEMResult \(error\)Second5\. USERAfter/);
  assert.doesNotMatch(pageText(partial.stdout), /Read|First/);

  await convert("review", "mixed.jsonl", "--turns", "3..3", "--toc", "-o", "excerpt.pdf");
  const excerpt = await readFile(join(dir, "excerpt.pdf"));
  const [selected] = checkContents(excerpt, ["USER"]);
  assert.deepEqual(selected.lines.slice(0, -1).map((l) => l.text), [
    "Conversation excerpt", "turns: 1", "1. USER", "Before", "Between", "After",
  ]);
});

test("a fenced user follow-up takes its heading and bookmark to the next page", async (t) => {
  const { dir, convert } = await fixture(t);
  const prefix = "x".repeat(83);
  await writeFile(join(dir, "followup.jsonl"), [
    JSON.stringify({ type: "ai-title", aiTitle: "Follow-up" }),
    message("assistant", [tool("a", "Read")]),
    message("user", [
      result("a", "row\n".repeat(39) + "End of result"),
      { type: "text", text: "```txt\n" + prefix + "tail\n```" },
    ]),
  ].join("\n"));
  const { stdout } = await convert("followup.jsonl", "--toc", "-o", "-");
  const body = checkContents(stdout, ["ASSISTANT", "SYSTEM", "USER"]);
  assert.equal(body.length, 2);
  assert.equal(body[0].lines.at(-2)!.text, "End of result");
  assert.deepEqual(body[1].lines.slice(0, 4).map((l) => l.text), ["3. USER", "txt", prefix, "tail"]);
  assert.deepEqual(markedCode(body), ["tail"]);
});

test("mixed message bookmarks stay with the result or user image that starts a turn", async (t) => {
  const { dir, convert } = await fixture(t);
  const source = join(dir, "page.jsonl");
  async function render(blocks: unknown[], roles: string[]) {
    await writeFile(source, [
      JSON.stringify({ type: "ai-title", aiTitle: "Page boundary" }),
      message("assistant", [tool("a", "Read")]), message("user", blocks),
    ].join("\n"));
    const { stdout } = await convert(source, "--toc", "-o", "-");
    const body = checkContents(stdout, ["ASSISTANT", ...roles]);
    assert.equal(body.length, 2);
    return body[1];
  }
  const resultPage = await render([
    { type: "text", text: "row\n".repeat(36) + "Before" }, result("a", "Output"),
  ], ["USER", "SYSTEM"]);
  assert.deepEqual(resultPage.lines.slice(0, -1).map((l) => l.text), ["3. SYSTEM", "Result", "Output"]);

  const imagePage = await render([
    result("a", "row\n".repeat(30)), wide, { type: "text", text: "Caption" },
  ], ["SYSTEM", "USER"]);
  assert.deepEqual(imagePage.lines.slice(0, -1).map((l) => l.text), ["3. USER", "Caption"]);
  assert.equal(imagePage.images.length, 1);
  const { top, height } = imagePage.images[0];
  const pageHeight = makeTheme(false).page.height;
  assert.ok(pageHeight - imagePage.lines[0].y < top && top + height < pageHeight - imagePage.lines[1].y);
});

test("--exclude-tool pairs original IDs before masking, preserves siblings and indexes visible turns", async (t) => {
  const { dir, convert } = await fixture(t);
  const a = "ghp_" + "A".repeat(26);
  const b = "ghp_" + "B".repeat(26);
  const source = [
    message("user", "Please check the map."),
    message("assistant", [
      root, tool(a, "Bash", "DROPINPUT"), tool(b, "bash", "KEEPINPUT"),
      { type: "thinking", thinking: "THOUGHT" },
    ]),
    message("user", [result(a, "DROPERROR", true), result(b, "KEEPERROR\n" + "row\n".repeat(31) + "TAIL", true)]),
    message("assistant", [tool("c", "mcp__atlas__list-files", "DROPSECOND")]),
    message("user", [result("c", "DROPLIST")]),
    message("user", [result(a, "DROPOUTPUT"), { type: "text", text: "Bash said hello. " + a }, wide]),
    message("assistant", "Done."),
  ].join("\n");
  await writeFile(join(dir, "map.jsonl"), source);
  const flags = ["--exclude-tool", "Bash", "--exclude-tool=mcp__atlas__list-files", "--toc", "-o", "-"];
  for (const extra of [[], ["--redact", "--compact"]]) {
    const { stdout, stderr } = await convert("convert", "map.jsonl", ...flags, ...extra);
    const body = checkContents(stdout, ["USER", "ASSISTANT", "SYSTEM", "USER", "ASSISTANT"]);
    assert.equal(body.flatMap((page) => page.images).length, 1);
    assert.ok(pageLayout(stdout)[0].lines.some((line) => line.text === "Tool filter applied"));
    const text = pageText(stdout);
    assert.match(text, /Tool filter.*2 calls.*3 results/);
    assert.match(text, /turns: 5.*Please check the map.*ROOT.*Tool: bash.*KEEPINPUT.*Result \(error\).*KEEPERROR.*4\. USERBash said hello.*Done\./);
    assert.doesNotMatch(text + stderr, /DROP|Tool: Bash|mcp__|Incomplete import/);
    if (extra.length) {
      assert.match(text, /truncated, --compact.*\[redacted:github-token\]/);
      assert.doesNotMatch(text + stderr, /ghp_|TAIL|THOUGHT/);
    } else {
      assert.match(text, /THOUGHT.*TAIL.*ghp_/);
    }
    // Changing only omitted data and repeating a name cannot change PDF bytes.
    const input = extra.length ? ["--stdin", "--agent=claude-code"] : ["-"];
    const pipe = convert(...input, ...flags, "--exclude-tool=Bash", ...extra);
    pipe.child.stdin!.end(source.replaceAll("DROP", "DIFFERENT"));
    assert.ok(stdout.equals((await pipe).stdout));
  }

  const original = await convert("map.jsonl", "--toc", "-o", "-");
  assert.match(pageText(original.stdout), /DROPINPUT.*DROPERROR.*DROPLIST.*DROPOUTPUT/);
  const none = await convert("map.jsonl", "--exclude-tool=Bas", "--toc", "-o", "-");
  assert.match(none.stderr.toString(), /No tool calls matched/);
  assert.ok(original.stdout.equals(none.stdout));
});

test("--exclude-tool uses each child's IDs and omits only the matched launcher's subtree", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "tree");
  await writeFile(parent + ".jsonl", [
    message("assistant", [root, tool("a", "Bash"), task("b", "Trip"), { ...task("c", "Map"), name: "Agent" }]),
    message("user", [result("a", "DROPROOT"), result("b", "DROPTASK"), result("c", "KEEPAGENT")]),
  ].join("\n"));
  const hidden = await child(parent, "trip", "Trip", [task("a", "Island"), { type: "text", text: "DROPCHILD" }]);
  await child(hidden, "island", "Island", "DROPGRANDCHILD");
  const kept = await child(parent, "map", "Map", "");
  await writeFile(kept + ".jsonl", [
    message("assistant", [tool("a", "Read"), tool("b", "Bash"), { ...task("c", "Hill"), name: "Agent" }]),
    JSON.stringify({ type: "user", isSidechain: true, agentId: "map", message: { role: "user", content: [
      result("a", "KEEPCHILD"), { type: "text", text: "Child prompt" }, result("b", "DROPINNER", true),
    ] } }),
  ].join("\n"));
  await child(kept, "hill", "Hill", "KEEPGRANDCHILD");

  for (const mode of ["inline", "appendix"]) {
    const { stdout } = await convert("tree.jsonl", "--exclude-tool=Task", "--exclude-tool=Bash",
      "--subagents-mode", mode, "--toc", "-o", "-");
    checkContents(stdout, ["ASSISTANT", "SYSTEM"]);
    const text = pageText(stdout);
    assert.doesNotMatch(text, /DROP|Trip|Island|Tool: Task|Tool: Bash|Unassigned/);
    assert.match(text, /3 calls.*3 results.*1 sub-agent/);
    assert.match(text, /Tool: Read · #1Tool: Agent · #2.*SYSTEMResult · #1KEEPCHILDUSERChild prompt/);
    for (const marker of ["KEEPCHILD", "KEEPAGENT", "KEEPGRANDCHILD"]) {
      assert.equal(text.split(marker).length, 2);
    }
    assert.equal(text.includes("Appendix — Sub-agents"), mode === "appendix");
  }
  const other = await convert("tree.jsonl", "--exclude-tool=Agent", "-o", "-");
  assert.match(pageText(other.stdout), /DROPGRANDCHILD.*DROPTASK/);
  assert.doesNotMatch(pageText(other.stdout), /KEEP|Tool: Agent/);
});

test("--exclude-tool filters unassigned children locally and removes empty appendix entries", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "map");
  await writeFile(parent + ".jsonl", message("assistant", [root, tool("same", "Read")]));
  const path = await child(parent, "loose", "", [tool("same", "Bash")]);
  const flags = ["map.jsonl", "--exclude-tool=Bash", "--subagents-mode=appendix", "--toc", "-o", "-"];
  const empty = await convert(...flags);
  checkContents(empty.stdout, ["ASSISTANT"]);
  assert.match(pageText(empty.stdout), /1 call and 0 results.*ROOT.*Tool: Read/);
  assert.doesNotMatch(pageText(empty.stdout), /Unassigned|Appendix|see appendix|Tool: Bash/);

  const output = message("user", [result("same", "CHILDMARK")]);
  await writeFile(path + ".jsonl", output);
  // The parent's call cannot resolve a child's orphan result.
  await assert.rejects(convert(...flags), (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
    assert.equal(error.code, 4);
    assert.equal(error.stdout.length, 0);
    assert.match(error.stderr.toString(), /no matching call/);
    return true;
  });
  await writeFile(path + ".jsonl", [
    output, message("assistant", [tool("same", "Bash")]), message("user", "Keep me"),
  ].join("\n"));
  const partial = await convert(...flags);
  checkContents(partial.stdout, ["ASSISTANT", "SYSTEM"]);
  assert.match(pageText(partial.stdout), /Tool: Read.*Unassigned.*Appendix.*Keep me/);
  assert.doesNotMatch(pageText(partial.stdout), /CHILDMARK|Tool: Bash/);
});

test("--exclude-tool rejects unsafe pairings and empty output before writing", async (t) => {
  const { dir, convert } = await fixture(t);
  const file = join(dir, "map.jsonl");
  const call = message("assistant", [tool("a", "Bash")]);
  const answer = message("user", [result("a", "OUTPUTMARK")]);
  await writeFile(join(dir, "old.pdf"), "original");
  async function reject(reason: RegExp, output: string, name = "Bash") {
    await assert.rejects(convert("map.jsonl", "--exclude-tool", name, "--toc", "-o", output),
      (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 4);
        assert.equal(error.stdout.length, 0);
        assert.match(error.stderr.toString(), reason);
        assert.doesNotMatch(error.stderr.toString(), /Rendering|MARK/);
        return true;
      });
  }
  await writeFile(file, [call, answer].join("\n"));
  for (const out of ["-", "new.pdf", "old.pdf"]) await reject(/excluded by filters/, out);
  const pipe = convert("-", "--compact", "--exclude-tool=Bash");
  pipe.child.stdin!.end([call, answer, message("assistant", [{ type: "thinking", thinking: "MARK" }])].join("\n"));
  await assert.rejects(pipe, { code: 4, stdout: Buffer.alloc(0) });
  const prompt = message("user", "PROMPTMARK");
  for (const bad of [
    answer, message("user", [result("", "MARK")]), message("assistant", [tool(" ", "Bash")]),
    message("assistant", [tool("a", "")]), [call, answer, call].join("\n"),
    message("user", [{ type: "tool_result", content: "MARK" }]),
    message("assistant", [{ type: "tool_use", name: "Bash", id: 1 }]),
    [call, answer, message("assistant", [tool("a", "Read")])].join("\n"),
  ]) {
    await writeFile(file, prompt + "\n" + bad);
    await reject(/Cannot apply --exclude-tool/, "-");
  }
  await writeFile(file, [prompt, message("assistant", [task("a", "Trip")])].join("\n"));
  const path = await child(join(dir, "map"), "unknown", "Other", "CHILDMARK");
  await reject(/unassigned sub-agent/i, "new.pdf", "Task");
  await writeFile(path + ".meta.json", JSON.stringify({ description: "Trip" }));
  await writeFile(file, message("assistant", [root, task("a", "Trip"), { ...task("b", "Trip"), name: "Agent" }]));
  await reject(/unassigned sub-agent/i, "-", "Agent");
  const skipped = await convert("map.jsonl", "--exclude-tool=Agent", "--no-subagents", "-o", "-");
  assert.match(pageText(skipped.stdout), /ROOT.*Tool: Task/);
  assert.equal(await readFile(join(dir, "old.pdf"), "utf8"), "original");
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "map", "map.jsonl", "old.pdf", "second.jsonl"]);
});

test("--exclude-tool requires exact names and an explicit Claude input before discovery", async (t) => {
  const { dir, convert } = await fixture(t);
  const flag = "--exclude-tool=Bash";
  await assert.rejects(convert("list", flag), unknownOption("list"));
  await assert.rejects(convert("review", "first.jsonl", flag, "-o", "new.pdf"), unknownOption("review"));
  for (const args of [
    [flag], ["--current", flag], ["--agent=codex-exec", "-", flag], ["--agent=other", "missing.jsonl", flag],
    ["missing.jsonl", "--agent", "codex-exec", flag], ["missing.jsonl", "--exclude-tool"],
    ["missing.jsonl", "--exclude-tool", "-"], ["missing.jsonl", "--no-exclude-tool"],
    ...["", " ", " Bash", "Bash ", "Ba sh", "Bash,Read", "Ba*", "/Bash/", "-x", "Bash=Read", "Bad\nMARK"]
      .map((name) => ["missing.jsonl", flag, "--exclude-tool=" + name]),
  ]) {
    await assert.rejects(convert("convert", ...args, "-o", "new.pdf"),
      (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 2);
        assert.equal(error.stdout.length, 0);
        assert.doesNotMatch(error.stderr.toString(), /missing.jsonl|Parsing|Rendering|MARK/);
        return true;
      }, args.join(" "));
  }
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl"]);
  assert.match((await convert("convert", "--help")).stdout.toString(), /--exclude-tool.*exact.*repeat/i);
});

for (const key of ["sessionId", "agentId"]) {
  test(`--exclude-tool rejects conflicting ${key} values for one tool ID before output`, async (t) => {
    const { dir, convert } = await fixture(t);
    // These different original identifiers have the same display mask.
    const a = "ghp_" + "A".repeat(26);
    const b = "ghp_" + "B".repeat(26);
    const call = (id?: string) => JSON.stringify({
      type: "assistant", sessionId: "synthetic", [key]: id,
      message: { role: "assistant", content: [root, tool("x", "Bash")] },
    });
    const answer = (id?: string) => JSON.stringify({
      type: "user", sessionId: "synthetic", [key]: id,
      message: { role: "user", content: [result("x", "OUTPUTMARK", true)] },
    });
    const conflict = [call(a), answer(b)].join("\n");
    await writeFile(join(dir, "mixed.jsonl"), conflict);
    const full = await convert("mixed.jsonl", "-o", "-");
    assert.match(pageText(full.stdout), /ROOT.*Tool: Bash.*OUTPUTMARK/);

    for (const [input, output, source] of [
      ["mixed.jsonl", "new.pdf", ""],
      ["-", "-", [answer(b), call(a)].join("\n")],
      // A call without metadata cannot bridge two explicitly different owners.
      ["--stdin", "new.pdf", [call(), answer(a), answer(b)].join("\n")],
    ]) {
      const job = convert(input, "--redact", "--exclude-tool=Bash", "-o", output);
      if (source) job.child.stdin!.end(source);
      await assert.rejects(job, (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 4);
        assert.equal(error.stdout.length, 0);
        assert.match(error.stderr.toString(), new RegExp(`Cannot apply --exclude-tool.*conflicting ${key}`, "i"));
        assert.doesNotMatch(error.stderr.toString(), /ghp_|MARK|Rendering/);
        return true;
      });
    }
    assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "mixed.jsonl", "second.jsonl"]);

    for (const lines of [[call(a), answer()], [call(), answer(a)], [call(a), answer(a)]]) {
      const pipe = convert("-", "--exclude-tool=Bash", "-o", "-");
      pipe.child.stdin!.end(lines.join("\n"));
      const text = pageText((await pipe).stdout);
      assert.match(text, /1 call and 1 result.*ROOT/);
      assert.doesNotMatch(text, /MARK|Tool: Bash/);
    }
  });
}

test("convert --only separates mixed messages, numbers calls and leaves source metadata out", async (t) => {
  const { dir, convert } = await fixture(t);
  const a = "ghp_" + "A".repeat(26);
  const b = "ghp_" + "B".repeat(26);
  const source = [
    '{"type":"ai-title","aiTitle":"TITLEMARK"}',
    JSON.stringify({ type: "user", sessionId: "synthetic", cwd: "/CWDMARK", gitBranch: "BRANCHMARK",
      timestamp: "2040-01-02T03:04:05Z", message: { role: "user", content: "PROMPT" } }),
    '{"type":"system","message":{"role":"user","content":"SYSTEMMARK"}}',
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"METAMARK"}}',
    '{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"SUMMARYMARK"}}',
    '{"type":"permission-mode","permissionMode":"MODMARK"}',
    message("assistant", [root, { type: "thinking", thinking: "THOUGHT" }, tall,
      tool(a, "Read", "FIRST"), tool(b, "Read", "SECOND"), tool("c", "Bash", "DROP")]),
    message("user", [
      { type: "text", text: "FOLLOWUP " + a },
      { type: "tool_result", tool_use_id: b, content: [{ type: "text", text: "QUOTED " + b }] },
      wide, result("c", "DROPRESULT"), result(a, "ERROR", true), { type: "text", text: "ENDPROMPT" },
    ]),
    message("user", [result(a, "OUTPUT\n" + "row\n".repeat(31) + "TAIL")]),
    message("assistant", "DONE"),
  ].join("\n");
  await writeFile(join(dir, execFileName), source);
  for (const role of ["user", "assistant"]) {
    const flags = ["--toc", "--redact", "--exclude-tool=Bash"];
    const { stdout, stderr } = await convert("convert", execFileName, "--only", role, ...flags);
    const path = stdout.toString().trim();
    const pdf = await readFile(path);
    const text = pageText(pdf);
    const title = role === "user" ? "User only" : "Assistant only";
    assert.equal(basename(path), title.replace(" ", "_") + ".pdf");
    assert.equal(property(pdf, "Title"), title);
    assert.equal(property(pdf, "CreationDate"), "D:19700101000000Z");
    assert.doesNotMatch(text + pdf.toString("latin1") + stderr, /MARK|ghp_|DROP/);
    assert.match(text, /Tool filter removed 1 call and 1 result/);
    assert.ok(pageLayout(pdf)[0].lines.some((line) => line.text.includes(title) && line.text.includes("Tool filter")));
    const body = checkContents(pdf, Array(role === "user" ? 2 : 4).fill(role.toUpperCase()));
    const images = body.flatMap((page) => page.images);
    assert.equal(images.length, 1);
    assert.equal(images[0].width > images[0].height, role === "user");
    if (role === "user") {
      assert.match(text, /1\. USERPROMPT2\. USERFOLLOWUP \[redacted:github-token\]ENDPROMPT/);
      assert.doesNotMatch(text, /ROOT|THOUGHT|Tool:|QUOTED|ERROR|OUTPUT|DONE|ASSISTANT|SYSTEM/);
    } else {
      assert.match(text, /ROOT.*THOUGHT.*Read.*#1.*FIRST.*Read.*#2.*SECOND/);
      assert.match(text, /2\. ASSISTANTResult.*#2.*QUOTED \[redacted:github-token\].*Result \(error\).*#1.*ERROR/);
      assert.match(text, /3\. ASSISTANTResult.*#1.*OUTPUT.*TAIL.*4\. ASSISTANTDONE/);
      assert.doesNotMatch(text, /PROMPT|FOLLOWUP|USER|SYSTEM/);
    }
    const pipe = convert("-", "--only=" + role, ...flags, "-o", "-");
    pipe.child.stdin!.end(source.replaceAll("MARK", "OTHER").replaceAll(role === "user" ? "QUOTED" : "PROMPT", "CHANGED"));
    assert.ok(pdf.equals((await pipe).stdout));
  }
  const compact = convert("--only=assistant", "--agent=claude-code", "--stdin", "--compact", "-o", "-");
  compact.child.stdin!.end(source);
  const text = pageText((await compact).stdout);
  assert.match(text, /DROPRESULT.*ERROR.*OUTPUT.*truncated, --compact.*DONE/);
  assert.doesNotMatch(text, /THOUGHT|TAIL|PROMPT/);
});

const promptBadge = "Sub-agent 1 · Prompts may come from the parent agent.";

async function promptExport(t: TestContext, count: number, prompt: string, filtered = false) {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "parentMARK");
  const calls = [task("callMARK", "descriptionMARK")];
  if (filtered) {
    calls.unshift(task("firstMARK", "hiddenMARK"));
    await child(parent, "firstMARK", "hiddenMARK", "answerMARK");
  }
  await writeFile(parent + ".jsonl", [
    message("user", Array(count).fill("row").join("\n")), message("assistant", calls),
  ].join("\n"));
  await childTranscript(parent, "childMARK", "descriptionMARK",
    ...(filtered ? [message("assistant", "replyMARK")] : []), message("user", prompt));
  return async (...flags: string[]) => {
    const { stdout, stderr } = await convert("convert", "parentMARK.jsonl", "--only=user", ...flags, "-o", "-");
    assert.doesNotMatch(pageText(stdout) + stdout.toString("latin1") + stderr, /MARK|ASSISTANT|Tool:/);
    return stdout;
  };
}

for (const count of [39, 40, 41, 42, 43]) {
  test(`--only=user indexes the complete inline sub-agent start after ${count} lines`, async (t) => {
    const render = await promptExport(t, count, "Check the plan.");
    const body = checkContents(await render("--toc"), ["USER", "SUB-AGENTS"]);
    assert.equal(body.length, count === 39 ? 1 : 2);
    const group = body.at(-1)!.lines.slice(-5, -1);
    assert.deepEqual(group.map((l) => l.text), ["2. SUB-AGENTS", promptBadge, "USER", "Check the plan."]);
    const { margin, height } = makeTheme(false).page;
    assert.deepEqual(group.map((l) => l.x), [margin + 6, margin + 20, margin + 20, margin + 14]);
    for (let i = 1; i < group.length; i++) {
      const gap = group[i - 1].y - group[i].y;
      assert.ok(gap > 12 && gap < 25);
    }
    if (count > 39) {
      assert.equal(body[0].lines.at(-2)!.text, "row");
      assert.ok(group[0].y > height - margin - 15);
    }
  });
}

test("compact inline starts follow filtering and reserve only the first visible prompt line", async (t) => {
  const rows = Array.from({ length: 60 }, (_, i) => `Prompt ${i + 1}`);
  // The leading blank and one visible line fit at 38 rows. The rest can flow.
  for (const count of [38, 39]) {
    const render = await promptExport(t, count, "\n" + rows.join("\n"), true);
    const pdf = await render("--compact", "--toc");
    const body = checkContents(pdf, ["USER", "SUB-AGENTS"]);
    assert.equal(body.length, 3);
    const lines = body[count === 38 ? 0 : 1].lines.map((l) => l.text);
    const start = lines.indexOf("2. SUB-AGENTS");
    assert.deepEqual(lines.slice(start, start + 4), ["2. SUB-AGENTS", promptBadge, "USER", rows[0]]);
    assert.deepEqual(pageLines(pdf).filter((l) => l.startsWith("Prompt ")), rows);
  }
});

test("without an index the group moves together, while an appendix keeps the short reference", async (t) => {
  const render = await promptExport(t, 42, "Check the plan.");
  const plain = await render("--compact");
  assert.doesNotMatch(plain.toString("latin1"), /\/Outlines|\/GoTo/);
  const pages = checkSubagentPages(plain);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[1].lines.map((l) => l.text), ["SUB-AGENTS", promptBadge, "USER", "Check the plan."]);
  const body = checkContents(await render("--toc", "--subagents-mode=appendix"), ["USER", "SUB-AGENTS"]);
  assert.equal(body.length, 2);
  assert.deepEqual(body[0].lines.slice(-3, -1).map((l) => l.text), ["2. SUB-AGENTS", "Sub-agent 1 (see appendix)"]);
  assert.deepEqual(body[1].lines.slice(0, -1).map((l) => l.text),
    ["Appendix — Sub-agents", promptBadge, "USER", "Check the plan."]);
});

test("convert --only keeps roles local through nested launchers, even without the parent speaker", async (t) => {
  const { dir, convert } = await fixture(t);
  const tree = join(dir, "tree");
  await writeFile(tree + ".jsonl", [
    message("user", "QUESTION"), message("assistant", [root, task("a", "TRIP")]),
    message("user", [result("a", "PARENTRESULT")]),
  ].join("\n"));
  const trip = await child(tree, "trip", "TRIP", "");
  await writeFile(trip + ".jsonl", [
    '{"type":"user","isSidechain":true,"agentId":"child","message":{"role":"user","content":"REQUEST"}}',
    message("assistant", [tool("a", "Read"), { ...task("b", "MAP"), name: "Agent" }]),
    message("user", [result("a", "CHILDRESULT"), { type: "text", text: "MORE" }]),
  ].join("\n"));
  const map = await child(trip, "map", "MAP", "");
  await writeFile(map + ".jsonl", [message("user", "DETAIL"), message("assistant", "ANSWER")].join("\n"));
  for (const mode of ["inline", "appendix"]) {
    const args = ["tree.jsonl", "--subagents-mode=" + mode, "--toc", "-o", "-"];
    const user = (await convert(...args, "--only=user")).stdout;
    checkContents(user, ["USER", "SUB-AGENTS"]);
    assert.match(pageText(user), /QUESTION.*USERREQUEST.*USERDETAIL.*USERMORE/);
    assert.doesNotMatch(pageText(user), /ASSISTANT|ROOT|TRIP|MAP|ANSWER|RESULT|Tool:|SYSTEM/);
    const assistant = (await convert(...args, "--only=assistant")).stdout;
    checkContents(assistant, ["ASSISTANT", "ASSISTANT"]);
    const text = pageText(assistant);
    assert.match(text, /ROOT.*Tool: Task.*Tool: Read.*Tool: Agent.*ANSWER.*CHILDRESULT/);
    assert.match(text, /PARENTRESULT/);
    assert.doesNotMatch(text, /USER|QUESTION|REQUEST|MORE|DETAIL|SYSTEM/);
    assert.equal(text.includes("Appendix — Sub-agents"), mode === "appendix");
    for (const role of ["user", "assistant"]) {
      const filtered = (await convert(...args, "--only=" + role, "--exclude-tool=Agent")).stdout;
      assert.doesNotMatch(pageText(filtered), /ANSWER|DETAIL|MAP/);
      assert.match(pageText(filtered), role === "user" ? /REQUEST.*MORE/ : /CHILDRESULT/);
      const trimmed = (await convert(...args, "--only=" + role, "--exclude-tool=Task")).stdout;
      checkContents(trimmed, [role.toUpperCase()]);
      assert.doesNotMatch(pageText(trimmed), /REQUEST|MORE|DETAIL|ANSWER|RESULT|SUB-AGENTS|Appendix/);
    }
  }
});

for (const role of ["user", "assistant"]) {
  for (const mode of ["inline", "appendix"]) {
    test(`convert --only ${role} matches source lines to visible sub-agent headings (${mode})`, async (t) => {
      const { dir, convert } = await fixture(t);
      const tree = join(dir, "SOURCEMARK");
      const launch = (description: string) => ({
        type: "tool_use", name: "Task", id: description + "IDMARK", input: { description },
      });
      await writeFile(tree + ".jsonl", message("assistant", [launch("Soil"), launch("Beds")]));
      // Soil disappears for user, while the first child of Beds disappears for assistant.
      await child(tree, "aMARK", "Soil", "REPLYSOIL", "TITLEMARK");
      const beds = await childTranscript(tree, "bMARK", "Beds",
        '{"type":"ai-title","aiTitle":"TITLEMARK"}',
        '{"type":"user","isSidechain":true,"agentId":"IDMARK","message":{"role":"user","content":"PROMPTBEDS"}}',
        message("assistant", [{ type: "text", text: "REPLYBEDS" }, launch("Depth"), launch("Seeds")]),
        '{"type":"user","text":"BROKENMARK"',
      );
      await childTranscript(beds, "aMARK", "Depth", message("user", "PROMPTDEPTH"));
      await childTranscript(beds, "bMARK", "Seeds",
        message("user", [{ type: "text", text: "PROMPTSEEDS" }, { type: "UNKNOWNMARK" }]),
        message("assistant", "REPLYSEEDS"),
      );
      await childTranscript(tree, "cMARK", "UNASSIGNEDMARK", message("user", "PROMPTPATH"), message("assistant", "REPLYPATH"));

      const { stdout, stderr } = await convert(execFileName, "--only", role, "--subagents-mode", mode, "--toc", "-o", "-");
      const lines = pageLines(stdout);
      const text = lines.join("");
      const user = role === "user";
      const nested = user ? "1.2" : "2.1";
      const parent = user ? "1" : "2";
      assert.match(text, /Incomplete import/);
      assert.equal(property(stdout, "Title"), user ? "User only" : "Assistant only");
      assert.doesNotMatch(text + stdout.toString("latin1") + stderr, /MARK/);
      assert.doesNotMatch(text + stderr, user ? /REPLY|ASSISTANT|Tool:/ : /PROMPT|USER/);
      assert.equal(text.includes(`Sub-agent ${parent} (see appendix)`), mode === "appendix");
      const labels = lines.filter((s) => /^(Sub-agent \d|PROMPT|REPLY)/.test(s) && !s.includes("see appendix"))
        .map((s) => s.split(" · ")[0]);
      assert.deepEqual(labels, user ? [
        "Sub-agent 1", "PROMPTBEDS", "Sub-agent 1.1", "PROMPTDEPTH", "Sub-agent 1.2", "PROMPTSEEDS",
        "Sub-agent 2", "PROMPTPATH",
      ] : [
        "Sub-agent 1", "REPLYSOIL", "Sub-agent 2", "REPLYBEDS", "Sub-agent 2.1", "REPLYSEEDS",
        "Sub-agent 3", "REPLYPATH",
      ]);
      assert.ok(stderr.toString().includes("1 malformed line and 1 unsupported block " +
        `(sub-agent ${nested} source line 1, sub-agent ${parent} source line 4)`), stderr.toString());
    });
  }
}

test("convert --only warns about hidden sub-agent sources without assigning PDF numbers", async (t) => {
  const { dir, convert } = await fixture(t);
  const tree = join(dir, "first");
  await child(tree, "aMARK", "QUIETMARK", "REPLYMARK");
  await childTranscript(tree, "bMARK", "HIDDENMARK", message("assistant", "REPLYMARK"), "{BROKENMARK");
  await childTranscript(tree, "cMARK", "EMPTYMARK", "{BROKENMARK");
  await childTranscript(tree, "dMARK", "EMPTYMARK", "{BROKENMARK");
  const { stdout, stderr } = await convert("first.jsonl", "--only=user", "-o", "-");
  assert.match(stderr.toString(), /3 malformed lines \(e\.g\. hidden sub-agent source line 2, hidden sub-agent source line 1\)/);
  assert.match(pageText(stdout), /Incomplete import.*USERfirst/);
  assert.doesNotMatch(pageText(stdout) + stderr, /MARK|Sub-agent \d|SUB-AGENTS|ASSISTANT/);
});

test("convert --only rejects bad options before discovery or output", async (t) => {
  const { dir, convert } = await fixture(t);
  for (const args of [
    ["--only=user"], ["--only=assistant", "--current"], ["--current", "--only=user", "first.jsonl"],
    ["first.jsonl", "--only"], ["first.jsonl", "--only="], ["first.jsonl", "--no-only"],
    ["first.jsonl", "--only=user", "--only", "assistant"], ["first.jsonl", "--only=user", "--only=user"],
    ["first.jsonl", "--only=user", "--turns=1..1"], ["first.jsonl", "--only=user", "--agent=other"],
    ["-", "--only=assistant", execFlag], ["first.jsonl", "--only=user", "--subagents-mode=bad"],
    ...["system", "USER", "user,assistant", " user", "false", "user=assistant"].map((r) => ["first.jsonl", "--only", r]),
  ]) {
    const result = await terminal(dir, [], ["convert", ...args, "-o", "new.pdf"], 2);
    assert.equal(result.reads, 0);
    assert.deepEqual(result.prompts, []);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--only|--help|only input|--subagents-mode/);
  }
  await assert.rejects(convert("MISSINGMARK.jsonl", "--only=user"), safeFailure(3));
  assert.deepEqual((await readdir(dir)).sort(), ["first.jsonl", "second.jsonl", "terminal.json"]);
});

test("convert --only fails closed on ambiguous tools, unsupported input and empty selections", async (t) => {
  const { dir, convert } = await fixture(t);
  const file = join(dir, execFileName);
  const call = message("assistant", [tool("x", "Read")]);
  const answer = message("user", [result("x", "MARK")]);
  const dialogue = [message("user", "PROMPTMARK"), message("assistant", "REPLYMARK")].join("\n");
  await writeFile(join(dir, "old.pdf"), "original");
  async function reject(source: string, role: string, output: string, ...args: string[]) {
    await writeFile(file, source);
    await assert.rejects(convert(execFileName, "--only", role, "--redact", "-o", output, ...args),
      (error: Error & { code: number; stdout: Buffer; stderr: Buffer }) => {
        assert.equal(error.code, 4);
        assert.equal(error.stdout.length, 0);
        assert.match(error.stderr.toString(), /--only/);
        assert.doesNotMatch(error.stderr.toString(), /MARK|Rendering/);
        return true;
      });
  }
  for (const [i, bad] of [
    answer, call + "\n" + answer + "\n" + call, message("assistant", [tool(" ", "Read")]),
    message("assistant", [{ type: "tool_use", name: "Read" }]),
    message("user", [{ type: "tool_result", content: "MARK" }]),
    call + "\n" + answer.replace("synthetic", "other"),
    [call, answer.replace("{", '{"agentId":"a",'), answer.replace("{", '{"agentId":"b",')].join("\n"),
  ].entries()) {
    await reject(dialogue + "\n" + bad, i % 2 ? "user" : "assistant", i % 2 ? "new.pdf" : "-");
  }
  await reject(capture(execMessage("m", "MARK")), "assistant", "-");
  await reject(message("assistant", [{ type: "thinking", thinking: "MARK" }]), "assistant", "-", "--compact");
  await reject(call + "\n" + answer, "user", "new.pdf");
  await reject(call + "\n" + answer, "assistant", "old.pdf", "--exclude-tool=Read");
  const path = await child(join(dir, "SOURCEMARK"), "loose", "", "");
  await writeFile(path + ".jsonl", answer);
  await reject(dialogue + "\n" + call, "user", "new.pdf");
  await reject(dialogue + "\n" + call, "assistant", "-", "--exclude-tool=Task");
  const skipped = await convert(execFileName, "--only=assistant", "--no-subagents", "-o", "-");
  assert.match(pageText(skipped.stdout), /REPLYMARK.*Tool: Read/);
  assert.equal(await readFile(join(dir, "old.pdf"), "utf8"), "original");
  assert.deepEqual((await readdir(dir)).sort(), ["SOURCEMARK", execFileName, "first.jsonl", "old.pdf", "second.jsonl"]);
});

test("convert --only keeps child roles independent of flags and rejects ambiguous launchers", async (t) => {
  const { dir, convert } = await fixture(t);
  const parent = join(dir, "host");
  const sub = await child(parent, "PRIVATE", "Match", "");
  const input = message("user", "Request");
  const reply = message("assistant", "Answer");
  const launch = message("assistant", [task("a", "Match")]);
  await writeFile(parent + ".jsonl", launch);
  for (const flags of ["", '"isSidechain":true,"agentId":"PRIVATE",']) {
    await writeFile(sub + ".jsonl", [input, reply].map((line) => line.replace("{", "{" + flags)).join("\n"));
    const user = (await convert("host.jsonl", "--only=user", "--toc", "-o", "-")).stdout;
    checkContents(user, ["SUB-AGENTS"]);
    assert.match(pageText(user), /Sub-agent 1.*parent agent.*USERRequest/);
    assert.doesNotMatch(pageText(user), /PRIVATE|Answer|Match|ASSISTANT/);
    const assistant = (await convert("host.jsonl", "--only=assistant", "-o", "-")).stdout;
    assert.match(pageText(assistant), /Sub-agent 1.*ASSISTANTAnswer/);
    assert.doesNotMatch(pageText(assistant), /PRIVATE|Request|USER/);
  }
  await writeFile(parent + ".jsonl", capture(execMessage("m", "Foreign")));
  await assert.rejects(convert("host.jsonl", "--agent=claude-code", "--only=user", "-o", "-"),
    { code: 4, stdout: Buffer.alloc(0) });
  await writeFile(parent + ".jsonl", launch + "\n" + message("assistant", [task("b", "Match")]));
  await assert.rejects(convert("host.jsonl", "--only=user", "-o", "-"), /--no-subagents/);
  await writeFile(parent + ".jsonl", launch);
  await child(parent, "other", "Match", "Answer");
  await assert.rejects(convert("host.jsonl", "--only=assistant", "-o", "-"), /--no-subagents/);
});

test("convert --only resolves late calls without moving results or accepting conflicting roles", async (t) => {
  const { convert } = await fixture(t);
  const pipe = convert("--stdin", "--only=assistant", "--no-thinking", "--toc", "-o", "-");
  pipe.child.stdin!.end([
    message("user", [result("x", "BEFORE"), { type: "text", text: "QUESTION" }]),
    message("assistant", [tool("x", "Read"), { type: "thinking", thinking: "HIDDEN" }, result("x", "AFTER")]),
    "{bad",
  ].join("\n"));
  const { stdout } = await pipe;
  checkContents(stdout, ["ASSISTANT", "ASSISTANT"]);
  assert.match(pageText(stdout), /Assistant only.*Incomplete import.*Result · #1BEFORE.*Tool: Read · #1Result · #1AFTER/);
  assert.doesNotMatch(pageText(stdout), /HIDDEN|QUESTION/);

  const conflict = convert("-", "--only=user", "-o", "-");
  conflict.child.stdin!.end(message("user", "OK") + '\n{"type":"user","message":{"role":"assistant","content":"OTHER"}}');
  await assert.rejects(conflict, { code: 4, stdout: Buffer.alloc(0) });
});
