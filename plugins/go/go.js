// The shape of a Go file, read without a compiler: its top-level types,
// functions and methods, each with the lines it spans. It is a reader's aid,
// not a parser: it never fails, and on code it cannot follow it finds less,
// never something wrong enough to hide a line, since folds only ever come from
// braces that match.

/**
 * Words and punctuation with their zero-based line. Strings, raw strings,
 * runes and comments are skipped whole, so a brace inside one is never
 * counted. A token also records whether it is the first on its line.
 */
export function tokenize(source) {
  const tokens = [];
  let line = 0;
  let lineOfLast = -1;
  let i = 0;
  const n = source.length;
  const push = (t, extra = {}) => {
    tokens.push({ t, line, first: lineOfLast !== line, ...extra });
    lineOfLast = line;
  };
  const skipTo = (end) => {
    for (; i < end; i++) if (source[i] === '\n') line++;
  };
  while (i < n) {
    const c = source[i];
    if (c === '\n') {
      line++;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      i++;
    } else if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      skipTo(end === -1 ? n : end + 2);
    } else if (c === '`') {
      push('"');
      const end = source.indexOf('`', i + 1);
      skipTo(end === -1 ? n : end + 1);
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      push('"');
      i = Math.min(n, j + 1);
    } else if (/[\p{L}_]/u.test(c)) {
      let j = i + 1;
      while (j < n && /[\p{L}\p{N}_]/u.test(source[j])) j++;
      push(source.slice(i, j), { word: true });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\p{L}\p{N}_.]/u.test(source[j])) j++;
      push('0');
      i = j;
    } else {
      push(c);
      i++;
    }
  }
  return tokens;
}

/** The index of the token that closes the bracket opened at `from`. */
function closing(tokens, from) {
  const open = tokens[from].t;
  const close = { '(': ')', '[': ']', '{': '}' }[open];
  let depth = 0;
  for (let k = from; k < tokens.length; k++) {
    if (tokens[k].t === open) depth++;
    if (tokens[k].t === close && --depth === 0) return k;
  }
  return tokens.length - 1;
}

/** The receiver's type name: (s *Store), (Store), (s *Box[T]) --> Store, Store, Box. */
function receiverType(tokens) {
  let name = null;
  let depth = 0;
  for (const tok of tokens) {
    if (tok.t === '[') depth++;
    if (tok.t === ']') depth--;
    if (depth === 0 && tok.word) name = tok.t;
  }
  return name;
}

/**
 * The body brace of a declaration whose signature starts at `from`: the first
 * { outside brackets that does not open a struct or interface type in the
 * signature, or null when the line ends first (a function without a body).
 */
function bodyBrace(tokens, from) {
  let depth = 0;
  for (let k = from; k < tokens.length; k++) {
    const tok = tokens[k];
    if (k > from && tok.first && depth === 0 && tokens[k - 1].t !== ',' && tokens[k - 1].t !== '(') return null;
    if (tok.t === '(' || tok.t === '[') depth++;
    else if (tok.t === ')' || tok.t === ']') depth--;
    else if (tok.t === '{') {
      if (depth > 0) {
        k = closing(tokens, k);
        continue;
      }
      if (tokens[k - 1]?.t === 'struct' || tokens[k - 1]?.t === 'interface') {
        k = closing(tokens, k);
        continue;
      }
      return k;
    }
  }
  return null;
}

/**
 * Every top-level type, function and method in source order: { kind, name,
 * label, level, path, start, nameLine, open, close }. Lines are zero-based;
 * open and close are the lines of the body's braces, null for a declaration
 * without one.
 */
export function structure(source) {
  const tokens = tokenize(source);
  const found = [];
  const add = (entry) => found.push({ level: 1, open: null, close: null, ...entry });
  // a type spec: Name [T any] struct { ... }, or Name = other, or Name int
  const typeSpec = (k, start) => {
    const name = tokens[k];
    let j = k + 1;
    if (tokens[j]?.t === '[') j = closing(tokens, j) + 1;
    if (tokens[j]?.t === '=') j++;
    const entry = { kind: 'type', name: name.t, label: `type ${name.t}`, path: name.t, start, nameLine: name.line };
    if ((tokens[j]?.t === 'struct' || tokens[j]?.t === 'interface') && tokens[j + 1]?.t === '{') {
      const end = closing(tokens, j + 1);
      add({ ...entry, open: tokens[j + 1].line, close: tokens[end]?.t === '}' ? tokens[end].line : null });
      return end;
    }
    add(entry);
    return j;
  };

  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k];
    if (tok.t === '{' || tok.t === '(' || tok.t === '[') {
      depth++;
      continue;
    }
    if (tok.t === '}' || tok.t === ')' || tok.t === ']') {
      depth--;
      continue;
    }
    if (depth !== 0 || !tok.first) continue;

    if (tok.t === 'func') {
      let j = k + 1;
      let receiver = null;
      if (tokens[j]?.t === '(') {
        const end = closing(tokens, j);
        receiver = receiverType(tokens.slice(j + 1, end));
        j = end + 1;
      }
      const name = tokens[j];
      if (!name?.word) continue;
      const path = receiver ? `${receiver}.${name.t}()` : `${name.t}()`;
      const brace = bodyBrace(tokens, j);
      const entry = { kind: receiver ? 'method' : 'func', name: name.t, label: path, path, start: tok.line, nameLine: name.line };
      if (brace === null) {
        add(entry);
        continue;
      }
      const end = closing(tokens, brace);
      add({ ...entry, open: tokens[brace].line, close: tokens[end]?.t === '}' && end !== brace ? tokens[end].line : null });
      k = end;
    } else if (tok.t === 'type') {
      if (tokens[k + 1]?.t === '(') {
        const end = closing(tokens, k + 1);
        // one spec per line inside the group, each starting with its name
        for (let j = k + 2; j < end; j++) {
          if (tokens[j].first && tokens[j].word) j = typeSpec(j, tokens[j].line);
          else if (tokens[j].t === '{' || tokens[j].t === '(' || tokens[j].t === '[') j = closing(tokens, j);
        }
        k = end;
      } else if (tokens[k + 1]?.word) {
        k = typeSpec(k + 1, tok.line);
      }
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

/** A comment's location: the function, method or type it is in, then the line, which stays what the location resolves to. */
export function locationOf(source, line) {
  const at = line - 1;
  const hit = structure(source).find((e) => at >= e.start && at <= (e.close ?? e.nameLine));
  return hit ? `${hit.path} line ${line}` : `line ${line}`;
}

export function lineOf(_source, location) {
  const m = /(?:^| )line (\d+)$/.exec(location);
  return m ? Number(m[1]) : null;
}
