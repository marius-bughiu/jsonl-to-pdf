import { emitKeypressEvents, type Key } from "node:readline";
import pc from "picocolors";

interface Choice {
  label: string;
  details: string;
  compactDetails?: string;
  id?: string;
}

let graphemes: Intl.Segmenter;

// Budget for wide glyphs and for terminals that draw joined emoji separately.
function cells(cluster: string) {
  let width = 0;
  for (const ch of cluster) {
    if (/[\p{Mn}\p{Me}\u200d]/u.test(ch)) continue;
    width += ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
  }
  return Math.max(width, cluster.includes("\ufe0f") ? 2 : 1);
}

// Read from both ends so even a very long common prefix leaves the tail visible.
function fit(text: string, width: number) {
  if (width <= 0) return "";
  graphemes ??= new Intl.Segmenter();
  const parts = graphemes.segment(text);
  let left = 0, right = text.length, head = 0, tail = 0;
  while (left < right) {
    const takeHead = head < tail;
    const { segment } = parts.containing(takeHead ? left : right - 1)!;
    const size = cells(segment);
    const ellipsis = right - left > segment.length ? 1 : 0;
    if (head + tail + size + ellipsis > width) {
      return text.slice(0, left) + "…" + text.slice(right);
    }
    if (takeHead) {
      left += segment.length;
      head += size;
    } else {
      right -= segment.length;
      tail += size;
    }
  }
  return text;
}

function labels(choices: Choice[], width: number) {
  if (width < 3) return choices.map((_, i) => String(i + 1).slice(-width));
  const groups = new Map<string, number[]>();
  const rows = choices.map(({ label, details, compactDetails }, i) => {
    // Drop secondary metadata before squeezing a long title or path.
    const room = width - details.length;
    let name = fit(label, room);
    if (room < 18 && (room < 0 || name !== label)) {
      details = compactDetails && width >= compactDetails.length + 8 ? compactDetails : "";
      name = fit(label, width - details.length);
    }
    const row = name + details;
    const group = groups.get(row) ?? [];
    group.push(i);
    groups.set(row, group);
    return details ? name + pc.dim(details) : row;
  });

  // Shortening can create new collisions. Only use already-masked suffixes.
  for (const group of groups.values()) {
    if (group.length === 1) continue;
    const ids = group.map((i) => choices[i].id ?? "");
    const limit = Math.floor(width / 2);
    let suffixes = ids.map((id) => fit(/^[\w-]{13,}$/.test(id) ? "…" + id.slice(-8) : id, limit));
    if (new Set(suffixes).size !== group.length) {
      suffixes = ids.map((id) => fit(id, limit));
    }
    const numbered = new Set(suffixes).size !== group.length;
    group.forEach((i, j) => {
      const suffix = numbered ? `#${i + 1}` : suffixes[j];
      const room = width - cells(suffix) - 1;
      rows[i] = room > 0 ? fit(choices[i].label, room) + " " + pc.dim(suffix) : fit(suffix, width);
    });
  }
  return rows;
}

// Clack's select always reserves at least five options. Keep a single bounded
// window even on shorter terminals, with selection tied to position, not text.
export async function choose<T extends Choice>(message: string, choices: T[]): Promise<T | undefined> {
  const { stdin, stdout } = process;
  let index = 0, height = 0, width = 0;
  let rows: string[] = [];

  function clear() {
    return "\r" + (height > 1 ? `\x1b[${height - 1}A` : "") + "\x1b[J";
  }

  function draw() {
    const columns = stdout.columns || 80;
    const lines = stdout.rows || 24;
    // Reserve the marker, a space and the terminal's last column (auto-wrap).
    const prefix = columns >= 16 ? "│  " : "";
    const available = Math.max(0, columns - prefix.length - 3);
    if (!rows.length || width !== available) {
      width = available;
      rows = labels(choices, width);
    }
    const header = lines > 1 && columns > message.length + 3;
    const count = Math.min(rows.length, lines - Number(header));
    const start = Math.min(Math.max(0, index - Math.floor(count / 2)), rows.length - count);
    const frame = [];
    if (header) {
      const position = `  ${index + 1}/${rows.length}`;
      const title = "◆  " + message;
      frame.push(pc.cyan(title) + (title.length + position.length < columns ? pc.dim(position) : ""));
    }
    for (let i = start; i < start + count; i++) {
      const label = width ? " " + rows[i] : "";
      const option = i === index ? pc.green("●") + pc.bold(label) : pc.dim("○" + label);
      frame.push(pc.cyan(prefix) + option);
    }
    stdout.write((height ? clear() : "") + frame.join("\n"));
    height = frame.length;
  }

  const raw = stdin.isRaw;
  emitKeypressEvents(stdin);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  stdout.on("resize", draw);
  try {
    draw();
    return await new Promise<T | undefined>((resolve) => {
      function finish(value?: T) {
        stdin.off("keypress", keypress);
        stdin.off("end", finish);
        stdout.write(clear() + (value ? pc.dim(`◇  ${message}\n│  ${rows[index]}\n`) : ""));
        resolve(value);
      }
      function keypress(char: string, key: Key) {
        const name = key.name ?? "";
        if (char === "\x03" || name === "escape") return finish();
        if (name === "return" || name === "enter") return finish(choices[index]);
        if (["down", "right", "j", "l"].includes(name)) index = (index + 1) % rows.length;
        else if (["up", "left", "k", "h"].includes(name)) index = (index + rows.length - 1) % rows.length;
        else return;
        draw();
      }
      stdin.on("keypress", keypress);
      stdin.once("end", finish);
    });
  } finally {
    stdout.off("resize", draw);
    stdin.pause();
    if (stdin.isTTY) stdin.setRawMode(raw);
  }
}
