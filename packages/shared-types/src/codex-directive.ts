interface ParsedDirective {
  name: string;
  attributes: Record<string, string>;
}

export function parseCodexDirective(line: string, prefix: ":" | "::" = "::"): ParsedDirective | null {
  if (!line.startsWith(prefix)) return null;
  const match = /^([a-z][a-z0-9-]*)\{/.exec(line.slice(prefix.length));
  if (!match || !line.endsWith("}")) return null;
  const attributes: Record<string, string> = {};
  let cursor = prefix.length + match[0].length;
  const end = line.length - 1;
  while (cursor < end) {
    while (cursor < end && /\s/.test(line[cursor]!)) cursor += 1;
    if (cursor >= end) break;
    const keyMatch = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(line.slice(cursor));
    if (!keyMatch) return null;
    const key = keyMatch[0];
    cursor += key.length;
    while (cursor < end && /\s/.test(line[cursor]!)) cursor += 1;
    if (line[cursor] !== "=") return null;
    cursor += 1;
    while (cursor < end && /\s/.test(line[cursor]!)) cursor += 1;
    let value = "";
    if (line[cursor] === '"') {
      cursor += 1;
      let closed = false;
      while (cursor < end) {
        const character = line[cursor]!;
        cursor += 1;
        if (character === '"') { closed = true; break; }
        if (character !== "\\") { value += character; continue; }
        if (cursor >= end) return null;
        const escaped = line[cursor]!;
        cursor += 1;
        value += ({ n: "\n", r: "\r", t: "\t" } as Record<string, string>)[escaped] ?? escaped;
      }
      if (!closed) return null;
    } else {
      const valueMatch = /^[^\s}]+/.exec(line.slice(cursor));
      if (!valueMatch) return null;
      value = valueMatch[0];
      cursor += value.length;
    }
    attributes[key] = value;
  }
  return { name: match[1]!, attributes };
}
