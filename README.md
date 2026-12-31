# jsonl-to-pdf

> **Turn your AI coding sessions into shareable PDFs.**

[![npm](https://img.shields.io/npm/v/jsonl-to-pdf.svg)](https://www.npmjs.com/package/jsonl-to-pdf)
[![downloads](https://img.shields.io/npm/dm/jsonl-to-pdf.svg)](https://www.npmjs.com/package/jsonl-to-pdf)
[![license](https://img.shields.io/npm/l/jsonl-to-pdf.svg)](./LICENSE)

**`jsonl-to-pdf`** turns Claude Code `.jsonl` files into PDFs with formatted code blocks and nested sub-agent conversations. On **main**, you can also [export visible Codex CLI messages](#export-visible-codex-cli-messages).

## Make your first PDF

Try a **full local export** with two made-up messages and no Claude Code history. Use [Node.js](https://nodejs.org/) 18 or newer with npm. The first run may prompt you to download [jsonl-to-pdf from npm](https://www.npmjs.com/package/jsonl-to-pdf).

Run the whole block in Bash or zsh (Git Bash on Windows). It creates a fresh `pdf-demo` directory and stops if that name is taken. For another run, start in a different directory. **npm 1.0.3 can overwrite existing files.**

```bash
mkdir pdf-demo && cd ./pdf-demo &&
node -e '
  const lines = [
    ["user", "What changed?"],
    ["assistant", "The draft now includes a summary."]
  ].map(([role, content]) => JSON.stringify({
    type: role, sessionId: "demo", message: {role, content}
  }))
  require("node:fs").writeFileSync(
    "demo.jsonl", lines.join("\n"), {flag: "wx"}
  )
' &&
npx jsonl-to-pdf convert demo.jsonl -o demo.pdf
```

Open `demo.pdf` at the printed path. Both npm 1.0.3 and `main` show these messages on one page.

```text
USER
What changed?
ASSISTANT
The draft now includes a summary.
```

Run `npx jsonl-to-pdf --help` to check the CLI without opening any conversations. For an existing log, replace `session.jsonl` with its path and choose an unused output path separate from the log.

```bash
npx jsonl-to-pdf convert session.jsonl -o session.pdf
```

Full exports can include thinking, tool output, images and child sessions. [Check for `review` before sharing](#review-a-text-only-excerpt-before-sharing).

## Install for regular use

```bash
npm install --global jsonl-to-pdf
j2pdf --help
```

The package installs both `jsonl-to-pdf` and its short alias `j2pdf`. For examples marked **main**, [build from source](#contributing) and use `node /path/to/jsonl-to-pdf/dist/cli.js` in place of `jsonl-to-pdf`.

---

## Usage

The picker needs existing sessions. With no history, use the [first PDF example](#make-your-first-pdf).

**npm 1.0.3** reads session titles across projects before you choose a project. It has no title filter and can overwrite a PDF with the same name. Launch the picker in an empty directory.

```bash
# pick a project and session from your Claude Code history
jsonl-to-pdf

# list every Claude Code session on this machine
jsonl-to-pdf list
```

You can also launch the picker with `npx jsonl-to-pdf`, `bunx jsonl-to-pdf` or `pnpm dlx jsonl-to-pdf`.

### Find sessions by day

Check that `jsonl-to-pdf list --help` shows `YYYY-MM-DD` before using a date. Older builds can silently list every session.

```bash
jsonl-to-pdf list 2026-12-31
jsonl-to-pdf list --titles 2026-12-31
jsonl-to-pdf list --json 2026-12-31
```

On **main**, `list` and the picker use the **UTC date the JSONL file was last modified**. The examples above include files modified from `2026-12-31 00:00:00 UTC` up to, but excluding, `2027-01-01 00:00:00 UTC`. On narrow screens the picker can shorten a time to `23:59:59Z`. The `Z` means UTC.

`list` accepts one optional `YYYY-MM-DD` across all projects. Omit it for all sessions. Put the date before `--` because `list` ignores everything after it. An invalid date or extra argument exits with code 2.

The default listing uses file metadata only. Add `--titles` to read the matching files. With `--json`, the result is the same array of session records with ISO timestamps in `modifiedAt`, or `[]` if nothing matched.

The picker reads titles only for the project you choose. Press Enter for all sessions, newest first, or search by part of a title or session ID, ignoring case. A full date first finds sessions modified that day. If only titles or IDs match, the picker tells you before showing them. If nothing matches, try again without rereading the files.

On **main**, identical rows include an ID suffix. With `--redact`, the picker hides what you type and matches against masked titles and IDs. If two IDs look the same after masking, the picker numbers the choices.

### Review a text-only excerpt before sharing

Both npm 1.0.3 and **main** report `1.0.3`. Check the same CLI you plan to use for the export.

1. Run `jsonl-to-pdf --help` and find `review` under **COMMANDS**.
2. Run `jsonl-to-pdf review --help`. Check that **USAGE** names `jsonl-to-pdf review` and that `--output` is marked **(required)**. Verify that each flag you plan to use, including `--turns` and `--only`, appears there.

**If either check fails, stop before sharing.** npm 1.0.3 lacks `review` and shows `convert` help with a successful exit code. Never use `convert --review`. Older builds can silently ignore unknown flags.

On **main**, run this in the first example's `pdf-demo` directory to create a separate text-only excerpt.

```bash
jsonl-to-pdf review demo.jsonl -o excerpt.pdf
```

`review` reads one local Claude Code file and writes to a new path you choose. It never opens the picker, reads child sessions, derives a filename or writes PDF bytes to stdout. It keeps top-level user and assistant text in order and applies the same masking as `--redact`. The **Conversation excerpt** omits thinking, tool calls and results, images, attachments, system records and source metadata, including in PDF properties.

Use `--turns A..B` to keep one range, including both ends. For example, suppose `six.jsonl` contains these six messages.

| Position | User | Position | Assistant |
| --- | --- | --- | --- |
| 1 | Label? | 2 | Azure. |
| 3 | Trim the field? | 4 | Trim spaces. |
| 5 | Next step? | 6 | Test it. |

This command keeps just the question about trimming and its answer.

```bash
jsonl-to-pdf review six.jsonl --turns 3..4 -o pair.pdf
```

Count from 1 in the order plain `review` shows the masked messages. Each role heading counts once, even with multiple text blocks or consecutive messages from the same role. Blank lines and omitted records take no position. `--turns 1..1` keeps just the first message.

By default, `review` keeps both roles. Use `--only user` for prompts or `--only assistant` for replies. The range always applies first, regardless of flag order.

```bash
jsonl-to-pdf review six.jsonl --only user -o questions.pdf
jsonl-to-pdf review six.jsonl --turns 3..6 --only assistant --toc -o answers.pdf
```

The first PDF keeps messages 1, 3 and 5. The second keeps messages 4 and 6 and labels them **1. ASSISTANT** and **2. ASSISTANT** in both the table of contents and the text.

Pass each flag once. Use positive whole numbers without leading zeros for `--turns`. Invalid or repeated options and out-of-bounds ranges exit with code 2. If malformed lines or unsupported blocks cause an incomplete import, `review` warns and keeps the remaining matching text. With `--turns`, it exits with code 4 because positions may have shifted. If no text matches, `review` also exits with code 4. These errors write no PDF.

**Inspect the PDF and check the filename before sharing.** Messages can quote tool output, paths, personal details or secrets that masking misses.

### Filter a full export by speaker

Run `jsonl-to-pdf convert --help` with the binary you plan to use. Check that **`--only` appears under `convert`**. Support in `review` alone is insufficient. Older builds can silently ignore options even when the version number matches.

Save this fictional log as `garden.jsonl`. The last message contains a tool result and a follow-up prompt.

```jsonl
{"type":"user","sessionId":"garden","message":{"role":"user","content":"Where should the pond go?"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"Read","input":{"file_path":"plan.txt"}}]}}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"Near the gate."},{"type":"text","text":"Mark it in blue."}]}}
```

With `jsonl-to-pdf convert garden.jsonl --toc`, “Near the gate.” appears under **3. SYSTEM** and “Mark it in blue.” under **4. USER**. Each heading has its own index entry and bookmark.

Full exports keep blocks in order. Within a user message, a new heading starts whenever the visible content switches between tool results (**SYSTEM**) and user text or images (**USER**). Text inside a result stays with the result. If `--exclude-tool` removes a result between two user comments, both comments share one heading. In `review --turns`, the text of that message still counts as one turn.

```bash
jsonl-to-pdf convert garden.jsonl --only user --no-subagents -o prompts.pdf
jsonl-to-pdf convert - --only assistant --toc -o calls.pdf < garden.jsonl
```

The first PDF keeps both prompts, including “Mark it in blue.” Any images attached to the prompts stay with them. The second keeps the `Read` call and “Near the gate.” It also keeps assistant text, thinking and images when present. Call numbers link results to calls within each transcript without changing their order. Use `--compact` to hide thinking and shorten tool output, or [omit specific tools](#omit-noisy-tools-from-a-full-export) with `--exclude-tool`.

The cover, PDF title and optional index say **User only** or **Assistant only**. Generated filenames start with `User_only` or `Assistant_only`. The index numbers the remaining main headings from 1. In child files, roles are local to each conversation. **USER** can be a prompt from the parent agent. A **SUB-AGENTS** heading keeps matching child messages visible when the launcher is hidden. Use `--no-subagents` for the main file alone. Stdin never loads children.

Pass `--only` once with an explicit Claude Code file or stdin. Invalid or repeated `--only`, omitted input, `--current`, `--turns` and `--agent codex-exec` fail with code 2. Empty selections, conflicting roles, missing or duplicate call IDs, unmatched results, conflicting session or agent IDs for one call, and ambiguous launcher matches fail with code 4. These errors write no PDF.

**Filtering is for readability.** Kept messages and images can quote omitted content. Masking remains optional with `--redact`. Inspect the PDF and filename before sharing.

### Omit noisy tools from a full export

Run `jsonl-to-pdf convert --help` with the binary you plan to use. Check that it lists **`--exclude-tool`** before relying on it. Older builds, including npm 1.0.3, can silently ignore unknown options. The version number alone cannot confirm support.

For example, save this fictional Claude Code log as `atlas.jsonl`.

```jsonl
{"type":"user","sessionId":"atlas","message":{"role":"user","content":"Which island is on the map?"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Checking the map."},{"type":"tool_use","id":"a","name":"Bash","input":{"command":"ls"}},{"type":"tool_use","id":"b","name":"Read","input":{"file_path":"map.txt"}}]}}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"map.txt"},{"type":"tool_result","tool_use_id":"b","content":"Fern Island"}]}}
{"type":"assistant","message":{"role":"assistant","content":"The map shows Fern Island."}}
```

```bash
jsonl-to-pdf convert atlas.jsonl --exclude-tool Bash --toc -o map.pdf
jsonl-to-pdf convert - --exclude-tool Bash --exclude-tool Read -o short.pdf < atlas.jsonl
```

The first PDF keeps the `Read` call and its result alongside the conversation. The second keeps just the three messages. Both keep the quoted island name. **Filtering is for readability. It does not remove quotes or guarantee privacy.** Check the text, images, properties and filename before sharing, even with `--redact`.

Use one exact, case-sensitive name per flag. Names can contain ASCII letters, digits, underscores and hyphens, with no leading hyphen. Repeating a name has no extra effect. Use an explicit Claude Code file or stdin. The picker, `--current`, `codex-exec`, `list` and `review` do not support this option.

Each included transcript uses its own original call IDs before masking. A call and its results may omit `sessionId` or `agentId`. If supplied values conflict within that group, conversion exits with code 4 before writing a PDF. For Claude Code logs without session IDs, pass `--agent claude-code` to skip auto-detection.

Excluding a call removes all matching results, including errors. Other blocks stay in order. Empty turns disappear before numbering. The cover counts omissions and `--toc` marks the index. If nothing matches, stderr tells you and the PDF stays unchanged.

Excluding `Task` or `Agent` also omits its uniquely linked child and all descendants, inline or in the appendix. An unassigned child makes launcher filtering unsafe. Use `--no-subagents` to skip all child files. Invalid options exit with code 2. Missing or duplicate call IDs, unnamed calls, results without a unique call, unsafe child matches and empty exports exit with code 4. These errors write no PDF.

### Find a turn on paper

On **main**, check the exact command you plan to use for `--toc` with `jsonl-to-pdf review --help` or `jsonl-to-pdf convert --help`. npm 1.0.3 lacks this flag and can ignore unknown options. For excerpts, also [verify review support](#review-a-text-only-excerpt-before-sharing).

```bash
jsonl-to-pdf review six.jsonl --turns 3..4 --toc -o indexed-pair.pdf
jsonl-to-pdf convert session.jsonl --toc -o indexed.pdf
```

`--toc` puts a selectable table of contents first. Read down the left column, then the right. Follow a row's link or find its printed page and matching numbered role heading. Page numbers include every contents page, the conversation and any appendix. If the cover warns of an incomplete import, the index does too.

Each visible main heading gets one entry. Nested replies keep their unnumbered headings. In the first example the index lists **1. USER** and **2. ASSISTANT**. It starts at 1 for the selected excerpt and includes no message previews or original positions. Full exports still include their usual content and metadata.

Use the flag once. It buffers pages in memory to fill in the index after layout. Omit it for the usual streaming export without an index, bookmarks or page numbers.

### Jump between turns with PDF bookmarks

Run `jsonl-to-pdf review --help` or `jsonl-to-pdf convert --help` with the build and command you plan to use. Look for **PDF bookmarks** in the `--toc` description. Earlier builds can print an index without adding bookmarks.

Export with [`--toc`](#find-a-turn-on-paper). Open your PDF viewer's **Bookmarks** or **Outline** panel and expand **Table of contents** if needed. Select a numbered role to jump to its heading from anywhere in the PDF. Select **Table of contents** itself to return to the first index page.

Turn bookmarks show only the number and role printed in the index. Numbering starts at 1 after selection and filtering. Sub-agent replies have no bookmarks. For a [Codex turn with several messages](#export-visible-codex-cli-messages), expand **1. ASSISTANT** to jump to a specific message.

### Export visible Codex CLI messages

Run `jsonl-to-pdf convert --help` with the **same binary** you will use for the export. Continue only if it names **`codex-exec`**. Both npm 1.0.3 and builds with this feature can report `1.0.3` and list `--agent`.

Use the captured stdout of one successful [`codex exec --json` turn](https://learn.chatgpt.com/docs/non-interactive-mode#make-output-machine-readable). A Codex `-o` last-message file, saved session history or multiple runs won't work. The converter never runs Codex or searches for captures.

For an offline example, save these fictional events as `exec.jsonl` in an empty directory.

```jsonl
{"type":"thread.started","thread_id":"fictional"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"a","type":"agent_message","text":"I checked the orchard."}}
{"type":"item.completed","item":{"id":"b","type":"agent_message","text":"Both trees are in bloom."}}
{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":5}}
```

```bash
jsonl-to-pdf convert exec.jsonl --agent codex-exec -o findings.pdf
jsonl-to-pdf convert - --agent codex-exec --toc -o from-stdin.pdf < exec.jsonl
```

Both PDFs show one **ASSISTANT** turn. **Message 1** introduces the progress update and **Message 2** introduces the reply. With `--toc`, each message has a linked row and a bookmark under **1. ASSISTANT**, even when both start on the same page. A turn with just one message keeps the usual assistant heading and needs no extra entry.

Only completed `agent_message` text appears, in order of first completion. Exact replays of a message ID appear once. Identical text with different IDs appears separately. The PDF omits item IDs, reasoning, tool records, images and session metadata.

The adapter requires an explicit file or stdin. Omit `-o` for `codex-exec.pdf` (numbered if taken), or use `-o -` for PDF bytes on stdout.

If usable text remains, malformed JSON and invalid messages cause one **Incomplete import** warning and a notice on the PDF. The converter exits with code 4 before output if the run failed, has missing or repeated boundaries, mixes formats, contains conflicting messages for one ID or has no usable messages.

**Check the text and filename before sharing.** Masking is always on, but visible messages can quote private paths, tool output or secrets the redactor misses.

### Fenced code in dialogue

On **main**, `convert` and `review` show fenced snippets in selectable PT Mono. Put three backticks on separate, unindented lines before and after the code in one text block. The opening line can include a language tag such as `ts` or `c++`. The PDF shows the tag above the code.

Tags can contain up to 32 ASCII letters or digits, with `_`, `.`, `+`, `#` and `-` also allowed after the first character. Indentation, repeated spaces and blank lines are preserved. Tabs expand to four spaces. Long lines wrap within the box and code can continue onto another page.

Inline backticks, unmatched or split fences, tildes, longer fences and extra options stay literal. The exporter never runs snippets, loads linked resources or interprets HTML. It applies no syntax highlighting or general Markdown formatting. A snippet still counts as part of its message for `review --turns`.

### Languages in exported PDFs

On **main**, `convert` and `review` embed subsets of PT Sans and PT Mono for common Latin Extended and Cyrillic text. Rendering works offline after npm installation. npm 1.0.3 can garble these characters without warning.

If a character cannot be displayed and copied reliably, the page shows **◊** in its place. This includes CJK text, most emoji and some symbols. The CLI warns once per affected PDF on stderr without quoting the text. Check the original before sharing if you see that warning. Full exports can still include the original title in PDF properties and the filename. `review` keeps the neutral **Conversation excerpt** title.

### Conversion flags

Use one input per invocation of `convert`. Pass a single file or read from stdin. For Claude Code, you can also use `--current` or omit the input to open the picker. For multiple files, use the [batch loop](#recipes) to create one PDF per file.

Specify `-o` or `--output` at most once. On **main**, extra files, conflicting inputs or repeated output options cause `convert` to exit with code 2 before reading a session or writing a PDF.

**npm 1.0.3** can silently choose the first file or destination and overwrite existing files. With `-o -` it writes a PDF to disk and prints its path. It can ignore `--no-thinking` and `--no-subagents`, and `--redact` can leave sensitive text in titles, metadata and filenames.

| Flag | What it does on main |
|---|---|
| `-o, --output <path>` | Choose a new file, or use `-` to pipe the PDF to stdout with a file, stdin or `--current`. An existing path returns an error. |
| `-, --stdin` | Read a single JSONL stream from stdin. No child files are opened. |
| `--no-subagents` | Skip the conversations of any sub-agents the main agent spawned. |
| `--subagents-mode <mode>` | Render sub-agents inline (default), in an `appendix`, or omit them with `none`. |
| `--compact` | Hide thinking blocks and trim long tool I/O to ~30 lines. |
| `--only <user\|assistant>` | [Keep one speaker](#filter-a-full-export-by-speaker) in each Claude Code transcript. Results follow the assistant's calls. File or stdin only. |
| `--exclude-tool <name>` | [Omit a tool and its results](#omit-noisy-tools-from-a-full-export) by exact name. Repeat for more tools. Claude Code file or stdin only. |
| `--no-thinking` | Hide assistant *thinking* blocks only. |
| `--dark` | Dark theme. Looks great on a screen, less great on paper. |
| `--toc` | Add a [linked table of contents and printed page numbers](#find-a-turn-on-paper) plus [PDF bookmarks](#jump-between-turns-with-pdf-bookmarks). Also available with `review`. |
| `--redact` | Mask recognized patterns for AWS keys, GitHub tokens, OpenAI/Anthropic keys, `Bearer` headers, Slack tokens and private keys. |
| `--agent <id>` | Select `claude-code` or `codex-exec` once. Only Claude Code is auto-detected. |

Run `jsonl-to-pdf convert --help` for the full list.

On **main**, auto-detection looks for a Claude Code user or assistant message with a session ID and matching role. Bookkeeping records can come first. Detection stops after 80 physical lines or 256 KiB, whichever comes first. Blank and malformed lines count. The message must end with a line break within the byte limit or reach EOF before it.

If detection fails, the command exits with code 4 and writes no PDF. For a known Claude Code log, retry with `--agent claude-code` to skip detection. The limits apply only to detection. The importer reads the full input, including the prefix.

```bash
jsonl-to-pdf convert - -o demo.pdf < demo.jsonl
jsonl-to-pdf convert session.jsonl --agent claude-code -o session.pdf
```

---

## Why

- **Archive.** Conversations get rotated and forgotten. A PDF survives.
- **Share.** Attach a checked text-only excerpt to a PR.
- **Review.** Read your AI work the way you read code review — at a desk, on a flight, on paper.
- **Audit.** Review what the conversation log records about messages, tool calls and results.
- **Learn.** Hand juniors a real session as study material instead of a generic tutorial.

---

## What it captures

By default, `jsonl-to-pdf` includes the following content from supported Claude Code records.

- Every user prompt and assistant response
- *Thinking* blocks (the model's internal reasoning)
- Every tool call with its full input
- Every tool result, including the full bash output
- Image attachments, embedded inline
- **Sub-agents** — nested conversations from child files, shown inline by default or together in the appendix.

On **main**, a child appears under a `Task` or `Agent` call only when exactly one call and one child file share the same nonblank description within that parent. Matching uses the original description before masking. Children with missing, unmatched or ambiguous descriptions appear once under **Unassigned sub-agents**, in filename order. Distinct files with identical answers are kept. In the appendix, each child keeps its own nested conversations.

On **main**, `--compact` hides thinking blocks and trims long tool input and output. Use `--no-subagents` to omit nested conversations. The parent session still includes its own prompts, tool calls and results, which can repeat information from a child.

When **main** skips malformed JSON lines or unsupported message blocks, it reports counts and up to five example locations on stderr. This includes errors in any sub-agents you import. If readable turns remain, the export succeeds and the PDF cover says **Incomplete import**.

If there are no turns to export, **main** exits with code 4 and leaves stdout and existing files untouched. If your filters removed all the content, try again without those filters.

---

## Recipes

**Use these recipes only on main.** On npm 1.0.3, repeated titles can overwrite files, `-o -` pipes a path to `lp` and the compact recipe can still include child messages.

**Batch convert your last week.**

With no `-o`, each export prints its absolute path. Repeated titles get separate files such as `Review.pdf`, `Review-2.pdf` and `Review-3.pdf`.

```bash
jsonl-to-pdf list --json |
  jq -r '.[] | select(.modifiedAt > "2026-04-22") | .filePath' |
  while IFS= read -r f; do jsonl-to-pdf convert "$f" || exit 1; done
```

**Print to your default printer.**
```bash
jsonl-to-pdf convert session.jsonl -o - | lp
```

**Shorten a full export while retaining tools and images.**
```bash
jsonl-to-pdf convert session.jsonl --redact --compact --no-subagents -o compact.pdf
```

On **main**, `--redact` masks recognized patterns in text, including titles, metadata and generated filenames. It can miss secrets, personal details and paths. It leaves images and your chosen output path unchanged. **Check the text, images, document properties and filename by hand before sharing.**

---

## Where Claude Code keeps things

Claude Code writes one JSONL per session at `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`. Path encoding flattens separators to `-` (so `C:\S\my-app` becomes `C--S-my-app`). Sub-agent conversations live as separate JSONL files in `<session-id>/subagents/`. `jsonl-to-pdf list` walks all of that for you.

---

## Roadmap

- Adapters for **Aider**, **Cursor Compose**, **Gemini CLI**
- HTML output (for inline web sharing) and a static viewer
- Syntax highlighting for code blocks (Shiki tokens)

Open an issue if you have an agent that writes JSONL we should support.

---

## Contributing

```bash
git clone https://github.com/marius-bughiu/jsonl-to-pdf.git
cd jsonl-to-pdf
npm install
npm test
npm run build
node dist/cli.js list
```

PRs welcome. Adapter contributions especially welcome — see `src/adapters/claude-code.ts` for the shape.

With Bun installed, run `J2PDF_TEST_BUN=1 npm test` in a POSIX shell to also compile a temporary native binary and check both PDF commands and the bundled font notices offline.

---

## License

MIT — see [LICENSE](./LICENSE).

On **main**, `jsonl-to-pdf --font-licenses` prints both complete font notices offline, including in the standalone binary.

[PT Sans](https://github.com/google/fonts/blob/main/ofl/ptsans/OFL.txt) and [PT Mono](https://github.com/google/fonts/blob/main/ofl/ptmono/OFL.txt) are © 2010 and 2011 ParaType Ltd., respectively. The SIL Open Font License 1.1 permits PDF embedding and redistribution with software. Keep each font’s copyright and license notice when redistributing the fonts. The `@expo-google-fonts/pt-sans` and `@expo-google-fonts/pt-mono` packages include these notices in `LICENSE_FONT`. Together at version 0.4.1 they add about 1.16 MB to the download and 1.75 MB unpacked.
