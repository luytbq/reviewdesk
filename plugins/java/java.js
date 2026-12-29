// The shape of a Java file, read without a compiler: its types and their
// members, each with the lines it spans. It is a reader's aid, not a parser: it
// never fails, and on code it cannot follow it finds less, never something wrong
// enough to hide a line, since folds only ever come from braces that match.

const TYPE_KEYWORDS = new Set(['class', 'interface', 'enum', 'record']);
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'throw', 'try', 'do', 'else']);

/**
 * Words and punctuation with their zero-based line. Strings, text blocks,
 * characters and comments are skipped whole, so a brace inside one is never
 * counted.
 */
export function tokenize(source) {
  const tokens = [];
  let line = 0;
  let i = 0;
  const n = source.length;
  const skipTo = (end) => {
    for (; i < end; i++) if (source[i] === '\n') line++;
  };
  while (i < n) {
    const c = source[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\f') {
      i++;
    } else if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      skipTo(end === -1 ? n : end + 2);
    } else if (c === '"' && source.startsWith('"""', i)) {
      let j = i + 3;
      while (j < n && !source.startsWith('"""', j)) j += source[j] === '\\' ? 2 : 1;
      tokens.push({ t: '"', line });
      skipTo(Math.min(n, j + 3));
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      tokens.push({ t: '"', line });
      i = Math.min(n, j + 1);
    } else if (/[\p{L}_$]/u.test(c)) {
      let j = i + 1;
      while (j < n && /[\p{L}\p{N}_$]/u.test(source[j])) j++;
      tokens.push({ t: source.slice(i, j), word: true, line });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\p{L}\p{N}_.]/u.test(source[j])) j++;
      tokens.push({ t: '0', line });
      i = j;
    } else if (source.startsWith('...', i)) {
      tokens.push({ t: '...', line });
      i += 3;
    } else {
      tokens.push({ t: c, line });
      i++;
    }
  }
  return tokens;
}

/** The written type of each parameter between a header's parentheses: (long id, @Valid List<String> names) --> long, List<String>. */
function parameterTypes(tokens) {
  const params = [];
  let current = [];
  let depth = 0;
  for (const tok of tokens) {
    if (tok.t === '(' || tok.t === '<' || tok.t === '[') depth++;
    if (tok.t === ')' || tok.t === '>' || tok.t === ']') depth--;
    if (tok.t === ',' && depth === 0) {
      params.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) params.push(current);
  return params.map((param) => {
    const kept = [];
    for (let k = 0; k < param.length; k++) {
      const tok = param[k];
      if (tok.t === '@' && param[k + 1]?.word) {
        k++;
        while (param[k + 1]?.t === '.' && param[k + 2]?.word) k += 2;
        if (param[k + 1]?.t === '(') {
          let d = 0;
          for (k++; k < param.length; k++) {
            if (param[k].t === '(') d++;
            if (param[k].t === ')' && --d === 0) break;
          }
        }
        continue;
      }
      if (tok.t === 'final') continue;
      kept.push(tok);
    }
    // the last word is the parameter's name, unless it was all there was
    if (kept.length > 1 && kept.at(-1).word) kept.pop();
    let out = '';
    kept.forEach((tok, k) => {
      if (k > 0 && tok.word && (kept[k - 1].word || kept[k - 1].t === '?')) out += ' ';
      out += tok.t === ',' ? ', ' : tok.t;
    });
    return out;
  });
}

/** The tokens between the header's first parenthesis at depth 0 and the one that closes it. */
function parenthesized(header, from) {
  let depth = 0;
  for (let k = from; k < header.length; k++) {
    if (header[k].t === '(') depth++;
    if (header[k].t === ')' && --depth === 0) return header.slice(from + 1, k);
  }
  return header.slice(from + 1);
}

/**
 * What one header (the tokens of a declaration up to its { or ;) declares, in a
 * type's body or at the top of the file: a type, a method or constructor, or
 * nothing worth listing (a field, an initializer, an enum constant).
 */
function classify(header, owner) {
  let depth = 0;
  let firstParen = -1;
  let sawEquals = false;
  for (let k = 0; k < header.length; k++) {
    const tok = header[k];
    // an annotation and its arguments, @Table(name = "x"), declare nothing
    if (tok.t === '@' && header[k + 1]?.word && header[k + 1].t !== 'interface') {
      k++;
      while (header[k + 1]?.t === '.' && header[k + 2]?.word) k += 2;
      if (header[k + 1]?.t === '(') {
        let d = 0;
        for (k++; k < header.length; k++) {
          if (header[k].t === '(') d++;
          if (header[k].t === ')' && --d === 0) break;
        }
      }
      continue;
    }
    if (tok.t === '(') {
      if (depth === 0 && firstParen === -1 && !sawEquals) firstParen = k;
      depth++;
    } else if (tok.t === ')') {
      depth--;
    } else if (depth === 0 && tok.t === '=') {
      sawEquals = true;
    } else if (depth === 0 && tok.word && header[k - 1]?.t !== '.') {
      const isAnnotationType = tok.t === 'interface' && header[k - 1]?.t === '@';
      const next = header[k + 1];
      const isType = TYPE_KEYWORDS.has(tok.t) && next?.word && (tok.t !== 'record' || header[k + 2]?.t === '(' || header[k + 2]?.t === '<');
      if ((isType || isAnnotationType) && !sawEquals) {
        return { kind: 'type', keyword: isAnnotationType ? '@interface' : tok.t, name: next.t, nameLine: next.line };
      }
    }
  }
  if (firstParen > 0) {
    const name = header[firstParen - 1];
    if (name.word && !NOT_A_NAME.has(name.t)) {
      const types = parameterTypes(parenthesized(header, firstParen));
      return { kind: 'member', name: name.t, label: `${name.t}(${types.join(', ')})`, nameLine: name.line };
    }
    return null;
  }
  // a record's compact constructor: public Point { ... }
  if (owner?.keyword === 'record' && !sawEquals && header.at(-1)?.t === owner.name) {
    const name = header.at(-1);
    return { kind: 'member', name: name.t, label: `${name.t}()`, nameLine: name.line };
  }
  return null;
}

/**
 * Every type and member of the file in source order: { kind, name, label,
 * level, path, start, nameLine, open, close }. Lines are zero-based; open and
 * close are the lines of the body's braces, null for a member without a body,
 * and close stays null when the file ends before the body does.
 */
export function structure(source) {
  const tokens = tokenize(source);
  const found = [];
  // one frame per open brace: a type's body, or a block nothing is listed in
  const frames = [{ kind: 'file', entry: null, inEnumConstants: false }];
  let header = [];
  let parenDepth = 0;

  const declare = (decl, start, owner) => {
    const level = owner ? owner.level + 1 : 1;
    const path = owner ? `${owner.path}.${decl.kind === 'type' ? decl.name : decl.label}` : decl.name;
    const entry = {
      kind: decl.kind,
      keyword: decl.keyword,
      name: decl.name,
      label: decl.kind === 'type' ? `${decl.keyword} ${decl.name}` : decl.label,
      level,
      path,
      start,
      nameLine: decl.nameLine,
      open: null,
      close: null,
    };
    found.push(entry);
    return entry;
  };

  for (const tok of tokens) {
    const frame = frames.at(-1);
    const listing = frame.kind === 'file' || frame.kind === 'type';
    if (!listing) {
      if (tok.t === '{') frames.push({ kind: 'block', entry: null });
      if (tok.t === '}') {
        frames.pop();
        if (frame.entry) frame.entry.close = tok.line;
      }
      continue;
    }
    // inside a header's parentheses an annotation's {a, b} is not a body
    if (parenDepth > 0) {
      if (tok.t === '(') parenDepth++;
      if (tok.t === ')') parenDepth--;
      header.push(tok);
      continue;
    }
    if (tok.t === '(') {
      parenDepth++;
      header.push(tok);
    } else if (tok.t === '{') {
      const owner = frame.entry;
      const decl = frame.inEnumConstants ? null : classify(header, owner);
      const start = header[0]?.line ?? tok.line;
      if (decl?.kind === 'type') {
        const entry = declare(decl, start, owner);
        entry.open = tok.line;
        frames.push({ kind: 'type', entry, inEnumConstants: decl.keyword === 'enum' });
      } else if (decl?.kind === 'member') {
        const entry = declare(decl, start, owner);
        entry.open = tok.line;
        frames.push({ kind: 'block', entry });
      } else {
        frames.push({ kind: 'block', entry: null });
      }
      header = [];
    } else if (tok.t === ';') {
      if (frame.inEnumConstants) {
        frame.inEnumConstants = false;
      } else {
        const decl = classify(header, frame.entry);
        if (decl?.kind === 'member') {
          const entry = declare(decl, header[0].line, frame.entry);
          entry.close = null;
        }
      }
      header = [];
    } else if (tok.t === '}') {
      if (frames.length > 1) {
        frames.pop();
        if (frame.entry) frame.entry.close = tok.line;
      }
      header = [];
    } else {
      header.push(tok);
    }
  }
  return found;
}

/** The outline entries and folds text.js draws. */
export function outlineOf(source) {
  const found = structure(source);
  return {
    entries: found.map((e) => ({ level: e.level, text: e.label, line: e.nameLine })),
    folds: found.filter((e) => e.open !== null && e.close !== null).map((e) => ({ open: e.open, close: e.close })),
  };
}

/** The innermost type or member a zero-based line falls in. */
function enclosing(found, line) {
  let best = null;
  for (const e of found) {
    const end = e.close ?? (e.open === null ? e.nameLine : Infinity);
    if (line >= e.start && line <= end && (!best || e.start >= best.start)) best = e;
  }
  return best;
}

/** A comment's location: the member or type it is in, then the line, which stays what the location resolves to. */
export function locationOf(source, line) {
  const at = enclosing(structure(source), line - 1);
  return at ? `${at.path} line ${line}` : `line ${line}`;
}

export function lineOf(_source, location) {
  const m = /(?:^| )line (\d+)$/.exec(location);
  return m ? Number(m[1]) : null;
}
