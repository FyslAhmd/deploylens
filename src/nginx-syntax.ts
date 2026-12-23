export interface NginxDirective {
  name: string;
  args: string[];
  source: { file: string; line: number };
  children?: NginxDirective[];
}

interface Word {
  kind: "word";
  value: string;
  line: number;
}

type Token = Word | { kind: "{" | "}" | ";" };

const escapes: Record<string, string> = {
  "'": "'", '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t",
};

export function parseNginxSyntax(text: string, file: string): NginxDirective[] {
  const root: NginxDirective[] = [];
  const blocks = [root];
  let words: Word[] = [];

  for (const token of tokenize(text)) {
    if (token.kind === "word") {
      words.push(token);
      continue;
    }
    if (token.kind === "}") {
      if (words.length || blocks.length === 1) {
        throw new SyntaxError("Unexpected Nginx block end.");
      }
      blocks.pop();
      continue;
    }
    const [name, ...args] = words;
    if (!name?.value) {
      throw new SyntaxError("Missing Nginx directive name.");
    }

    const directive: NginxDirective = {
      name: name.value,
      args: args.map((arg) => arg.value),
      source: { file, line: name.line },
    };
    blocks[blocks.length - 1].push(directive);
    words = [];

    if (token.kind === "{") {
      if (blocks.length >= 64) {
        throw new SyntaxError("Nginx block nesting limit exceeded.");
      }
      directive.children = [];
      blocks.push(directive.children);
    }
  }

  if (words.length || blocks.length !== 1) {
    throw new SyntaxError("Incomplete Nginx directive or block.");
  }
  return root;
}

function* tokenize(text: string): Generator<Token> {
  let offset = 0;
  let line = 1;

  while (offset < text.length) {
    const char = text[offset];
    if (/\s/u.test(char)) {
      if (char === "\n") line++;
      offset++;
      continue;
    }
    if (char === "#") {
      const nextLine = text.indexOf("\n", offset);
      offset = nextLine < 0 ? text.length : nextLine;
      continue;
    }
    if (char === "{" || char === "}" || char === ";") {
      yield { kind: char };
      offset++;
      continue;
    }

    const startLine = line;
    const quote = char === "'" || char === '"' ? char : undefined;
    if (quote) offset++;
    let value = "";
    let closed = !quote;

    while (offset < text.length) {
      const current = text[offset];
      if (current === "\\") {
        const escaped = text[offset + 1];
        if (escaped === undefined) throw new SyntaxError("Incomplete Nginx escape.");
        if (escaped === "\n") line++;
        value += escapes[escaped] ?? "\\" + escaped;
        offset += 2;
        continue;
      }
      if (quote && current === quote) {
        closed = true;
        offset++;
        break;
      }
      if (!quote && current === "$" && text[offset + 1] === "{") {
        const end = text.indexOf("}", offset + 2);
        if (end < 0) throw new SyntaxError("Incomplete Nginx variable.");
        value += text.slice(offset, end + 1);
        line += text.slice(offset, end + 1).split("\n").length - 1;
        offset = end + 1;
        continue;
      }
      if (!quote && (current === "{" || current === "}" || current === ";" || /\s/u.test(current))) {
        break;
      }
      if (current === "\n") line++;
      value += current;
      offset++;
    }

    if (!closed) throw new SyntaxError("Unclosed Nginx quoted value.");
    yield { kind: "word", value, line: startLine };
  }
}
