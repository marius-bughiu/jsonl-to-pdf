const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "aws-access-key", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "aws-secret", re: /\b[A-Za-z0-9/+=]{40}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { name: "github-fine-grained", re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai-key", re: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}\b/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}/g },
  { name: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g },
];

export function redact(text: string): string {
  // Match the original text. Masking a 40-character segment first can
  // prevent the Bearer rule from recognizing the rest of the token.
  const matches: { start: number; end: number; name: string }[] = [];
  for (const { name, re } of PATTERNS) {
    for (const match of text.matchAll(re)) {
      matches.push({ start: match.index, end: match.index + match[0].length, name });
    }
  }
  if (!matches.length) return text;
  matches.sort((a, b) => a.start - b.start || b.end - a.end);

  // Keep the first label and extend its mask through any overlapping matches.
  let out = "";
  let offset = 0;
  for (const { start, end, name } of matches) {
    if (start >= offset) out += text.slice(offset, start) + `[redacted:${name}]`;
    offset = Math.max(offset, end);
  }
  return out + text.slice(offset);
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // JSON field names can contain credentials. Keep all values when keys collide.
      const label = redact(k);
      let key = label;
      let suffix = 2;
      while (key in out) key = `${label} (${suffix++})`;
      out[key] = redactDeep(v);
    }
    return out as T;
  }
  return value;
}
