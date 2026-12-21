// Splitting policy documents into passages. Pure code, so the Worker's admin
// tool and the Node loader split a document in exactly the same way.

export type PolicyRule = {
  // The rule's real line number in the file, so a citation can be checked by
  // opening the document.
  line: number;
  content: string;
};

export type ParsedPolicy = {
  title: string;
  rules: PolicyRule[];
};

// Policy files are deliberately simple: a title line (# ...), blank lines,
// and one rule per line. One rule per passage means a match is exactly one
// rule, which is what an answer cites.
export function parsePolicy(file: string, text: string): ParsedPolicy {
  const lines = text.split(/\r?\n/);
  let title = file;
  let titleSeen = false;
  const rules: PolicyRule[] = [];

  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith("#")) {
      if (!titleSeen) {
        title = line.replace(/^#+\s*/, "").trim() || file;
        titleSeen = true;
      }
      return;
    }
    rules.push({ line: index + 1, content: line });
  });

  return { title, rules };
}
