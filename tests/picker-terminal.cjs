// Preload in a child CLI only. Drive the real Clack prompts without a physical TTY.
const fs = require("node:fs");
const tty = require("node:tty");
const { syncBuiltinESMExports } = require("node:module");
const { PassThrough, Writable } = require("node:stream");
const { stripVTControlCharacters } = require("node:util");

const keys = JSON.parse(process.env.PICKER_KEYS);
const input = new PassThrough();
input.isTTY = true;
input.setRawMode = () => input;
Object.defineProperty(process, "stdin", { value: input });
Object.assign(process.stdout, { isTTY: true, rows: 24, columns: 100 });
tty.WriteStream = class extends Writable { isTTY = true; columns = 100; };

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

const prompts = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function (chunk, ...args) {
  const frame = stripVTControlCharacters(chunk.toString());
  if (frame.includes("◆  ")) {
    prompts.push({ frame, reads });
    const answer = keys.shift();
    if (answer !== undefined) setImmediate(() => input.write(answer));
  }
  return write(chunk, ...args);
};
process.on("exit", () => {
  fs.writeFileSync("terminal.json", JSON.stringify({ prompts, paths: [...paths], peak, reads }));
});
