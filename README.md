# jsonl-to-pdf

> **Turn your AI coding sessions into shareable PDFs.**

[![npm](https://img.shields.io/npm/v/jsonl-to-pdf.svg)](https://www.npmjs.com/package/jsonl-to-pdf)
[![downloads](https://img.shields.io/npm/dm/jsonl-to-pdf.svg)](https://www.npmjs.com/package/jsonl-to-pdf)
[![license](https://img.shields.io/npm/l/jsonl-to-pdf.svg)](./LICENSE)

Every conversation you have with Claude Code lives as a `.jsonl` file deep inside `~/.claude/projects/`. **`jsonl-to-pdf`** turns those into PDFs you can read, share, archive, attach to a PR, or hand to a teammate over Slack.

```
$ jsonl-to-pdf
◆ Project   C:\S\my-app
◆ Filter by title or ID (Enter for all)   billing
◆ Session   Refactor the billing module to use Stripe webhooks  · 2h ago · 412KB
◆ Include sub-agent conversations? › Yes

✓ Wrote refactor-the-billing-module-to-use-stripe-webhooks.pdf
```

That's it. Pick a session, get a PDF. Sub-agents nested inline, code blocks rendered properly, page-breaks that don't tear in the middle of a token.

---

## Make your first PDF

On macOS, Linux or Windows, use [Node.js](https://nodejs.org/) 18 or newer with npm. Run this command to check that the CLI starts without opening any conversations. The first run may prompt you to download [jsonl-to-pdf from npm](https://www.npmjs.com/package/jsonl-to-pdf).

```bash
npx jsonl-to-pdf --help
```

Run `npx jsonl-to-pdf` to pick a Claude Code session. If you already have a log, replace `session.jsonl` with its path and choose a new output filename.

```bash
npx jsonl-to-pdf convert session.jsonl -o session.pdf
```

> Version 1.0.3 can overwrite existing files and include content you asked to hide. Keep the original log separate and review the PDF before sharing.

You can also launch the picker with `bunx jsonl-to-pdf` or `pnpm dlx jsonl-to-pdf`.

## Install for regular use

```bash
npm install --global jsonl-to-pdf
j2pdf --help
```

The package installs both `jsonl-to-pdf` and its short alias `j2pdf`. Either name works in the examples below.

---

## Usage

```bash
# interactive: pick a project, then a session, then go
jsonl-to-pdf

# or aim it at a specific file
jsonl-to-pdf convert ~/.claude/projects/C--S-my-app/abc-123.jsonl

# pipe to a PDF reader, printer, or anywhere
jsonl-to-pdf convert session.jsonl -o - | lp

# list every Claude Code session on this machine
jsonl-to-pdf list
```

The picker lists projects from file metadata and reads titles only for the project you choose. Press Enter to see all its sessions, newest first, or type part of a title or session ID. Matching ignores case. If nothing matches, you can try again without rereading the files.

Identical rows include an ID suffix. With `--redact`, the picker hides what you type and matches against masked titles and IDs. If two IDs look the same after masking, the picker numbers the choices.

### Review a text-only excerpt before sharing

First run `jsonl-to-pdf --help` and check that **review** appears under **COMMANDS**. Then run `jsonl-to-pdf review --help` and look for the required `--output` option. If either is missing, stop. Older builds can share the same version number and silently ignore unknown flags. Never use `convert --review`.

```bash
jsonl-to-pdf review session.jsonl -o excerpt.pdf
```

`review` reads one local Claude Code file and writes to a new path you choose. It never opens the picker, reads child sessions, derives a filename or writes PDF bytes to stdout. It keeps top-level user and assistant text in order and applies the same masking as `--redact`. The **Conversation excerpt** omits thinking, tool calls and results, images, attachments, system records and source metadata, including in PDF properties.

**Read the remaining text and check the filename before sharing.** Messages can quote tool output, paths, personal details or secrets that masking misses. Skipped malformed lines or unsupported blocks produce an **Incomplete import** warning. If no review text survives, the command exits with code 4 and writes nothing.

Try this in an empty directory with no session history. The example creates two messages and refuses to replace an existing input.

```bash
node -e '
  const lines = [
    ["user", "What changed?"],
    ["assistant", "The draft now includes a summary."]
  ].map(([role, content]) => JSON.stringify({type: role, sessionId: "demo", message: {role, content}}))
  require("node:fs").writeFileSync("demo.jsonl", lines.join("\n"), {flag: "wx"})
'
jsonl-to-pdf review demo.jsonl --output demo.pdf
```

### Conversion flags

| Flag | What it does |
|---|---|
| `-o, --output <path>` | Choose a new file, or use `-` to pipe the PDF to stdout with a file or `--current`. An existing path returns an error. |
| `--no-subagents` | Skip the conversations of any sub-agents the main agent spawned. |
| `--subagents-mode <mode>` | Render sub-agents inline (default), in an `appendix`, or omit them with `none`. |
| `--compact` | Hide thinking blocks and trim long tool I/O to ~30 lines. |
| `--no-thinking` | Hide assistant *thinking* blocks only. |
| `--dark` | Dark theme. Looks great on a screen, less great on paper. |
| `--redact` | Mask recognized patterns for AWS keys, GitHub tokens, OpenAI/Anthropic keys, `Bearer` headers, Slack tokens and private keys. |
| `--agent <id>` | Force the adapter (default: auto-detect). |

Run `jsonl-to-pdf convert --help` for the full list.

---

## Why

- **Archive.** Conversations get rotated and forgotten. A PDF survives.
- **Share.** Drop one in a doc, attach to a PR, send a teammate the receipts.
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
- **Sub-agents** — when the main agent spawned a `Task`/`Agent`, that whole sub-conversation is rendered nested at the right place. Recursive. Sub-agents that spawn sub-agents work too.

For a shorter export, `--compact` hides thinking blocks and trims long tool input and output. Use `--no-subagents` to omit nested conversations. The parent session still includes its own prompts, tool calls and results, which can repeat information from a child.

When the CLI skips malformed JSON lines or unsupported message blocks, it reports counts and up to five example locations on stderr. This includes errors in any sub-agents you import. If readable turns remain, the export succeeds and the PDF cover says **Incomplete import**.

If there are no turns to export, the CLI exits with code 4 and leaves stdout and existing files untouched. If your filters removed all the content, try again without those filters.

---

## Recipes

**Batch convert your last week.**

With no `-o`, each export prints its absolute path. Repeated titles get separate files such as `Review.pdf`, `Review-2.pdf` and `Review-3.pdf`.

```bash
jsonl-to-pdf list --json |
  jq -r '.[] | select(.modifiedAt > "2026-04-22") | .filePath' |
  while IFS= read -r f; do jsonl-to-pdf convert "$f" || exit 1; done
```

**Attach as a CI artifact.**
```yaml
- run: npx -y jsonl-to-pdf convert "$CLAUDE_SESSION_FILE" -o session.pdf
- uses: actions/upload-artifact@v4
  with: { name: claude-session, path: session.pdf }
```

**Print to your default printer.**
```bash
jsonl-to-pdf convert session.jsonl -o - | lp
```

**Shorten a full export while retaining tools and images.**
```bash
jsonl-to-pdf convert session.jsonl --redact --compact --no-subagents -o compact.pdf
```

`--redact` masks recognized patterns in text, including titles, metadata and generated filenames. It can miss secrets, personal details and paths. It leaves images and your chosen output path unchanged. Review the PDF, its document properties and filename before sending it to anyone.

---

## Where Claude Code keeps things

Claude Code writes one JSONL per session at `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`. Path encoding flattens separators to `-` (so `C:\S\my-app` becomes `C--S-my-app`). Sub-agent conversations live as separate JSONL files in `<session-id>/subagents/`. `jsonl-to-pdf list` walks all of that for you.

---

## Roadmap

- Adapters for **Aider**, **OpenAI Codex CLI**, **Cursor Compose**, **Gemini CLI**
- HTML output (for inline web sharing) and a static viewer
- Syntax highlighting for code blocks (Shiki tokens)
- ToC with page numbers (currently: PDF outlines / bookmarks)
- Filtering: `--turns 5..15`, `--only assistant`, `--exclude-tool Bash`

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

---

## License

MIT — see [LICENSE](./LICENSE).
