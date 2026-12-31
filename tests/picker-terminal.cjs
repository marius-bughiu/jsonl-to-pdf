// Preload in a child CLI only. Drive the real prompts without a physical TTY.
const fs = require("node:fs");
const tty = require("node:tty");
const { syncBuiltinESMExports } = require("node:module");
const { PassThrough, Writable } = require("node:stream");
const { stripVTControlCharacters } = require("node:util");

const keys = JSON.parse(process.env.PICKER_KEYS);
const [columns, rows] = JSON.parse(process.env.PICKER_SIZE);
const input = new PassThrough();
input.isTTY = true;
input.isRaw = false;
input.setRawMode = (raw) => { input.isRaw = raw; return input; };
Object.defineProperty(process, "stdin", { value: input });
Object.assign(process.stdout, { isTTY: true, rows, columns });
tty.WriteStream = class extends Writable { isTTY = true; columns = columns; };

const paths = new Set();
let active = 0, peak = 0, reads = 0;
const open = fs.createReadStream;
fs.createReadStream = function (file, ...args) {
  if (!String(file).endsWith(".jsonl")) return open(file, ...args);
  paths.add(file);
  reads++;
  peak = Math.max(peak, ++active);
  // Simulate a read failure even on platforms that ignore Unix permission bits.
  const stream = open(file.endsWith("unreadable.jsonl") ? file + ".missing" : file, ...args);
  stream.once("close", () => active--);
  return stream;
};
syncBuiltinESMExports();

// Apply the prompt's ANSI edits to a bounded screen. A marker in the output
// stream can have scrolled off the screen or been erased before the next key.
const blank = () => Array(columns).fill(" ");
const screen = Array.from({ length: rows }, blank);
let x = 0, y = 0;
function newline() {
  x = 0;
  if (y < rows - 1) y++;
  else {
    screen.shift();
    screen.push(blank());
  }
}
function paint(text) {
  for (const [ch, arg, op] of text.matchAll(/\x1b\[([\d;?]*)([a-zA-Z])|./gsu)) {
    const n = Number(arg) || 1;
    switch (op) {
      case "A": y = Math.max(0, y - n); break;
      case "B": y = Math.min(rows - 1, y + n); break;
      case "D": x = Math.max(0, x - n); break;
      case "G": x = n - 1; break;
      case "J":
        screen[y].fill(" ", x);
        for (let i = y + 1; i < rows; i++) screen[i] = blank();
        break;
      case "K": screen[y].fill(" ", n === 2 ? 0 : x); break;
      case "m": case "h": case "l": break;
      case undefined: {
        if (ch === "\n") { newline(); break; }
        if (ch === "\r") { x = 0; break; }
        if (/\p{Mark}/u.test(ch)) { if (x) screen[y][x - 1] += ch; break; }
        // The wide characters in these fixtures are Han and emoji.
        const size = /[\p{Script=Han}\p{Emoji_Presentation}]/u.test(ch) ? 2 : 1;
        if (x + size > columns) newline();
        screen[y][x++] = ch;
        if (size === 2) screen[y][x++] = "";
        break;
      }
      default: throw new Error("Unsupported terminal operation " + op);
    }
  }
}

const prompts = [];
const write = process.stdout.write.bind(process.stdout);
let sending = false;
process.stdout.write = function (chunk, ...args) {
  if (keys.length || sending) paint(chunk.toString());
  const frame = stripVTControlCharacters(chunk.toString());
  if (!sending && (frame.includes("◆  ") || frame.includes("●"))) {
    const screens = [];
    prompts.push({ frame, reads, screens });
    const answer = keys.shift();
    if (answer !== undefined) setImmediate(() => {
      sending = true;
      for (const key of answer.match(/\x1b\[[A-D]|[^\x1b]+|\x1b/g)) {
        screens.push(screen.map((line) => line.join("").trimEnd()));
        input.write(key);
      }
      sending = false;
    });
  }
  return write(chunk, ...args);
};
process.on("exit", () => {
  fs.writeFileSync("terminal.json", JSON.stringify({ prompts, paths: [...paths], peak, reads, raw: input.isRaw }));
});
