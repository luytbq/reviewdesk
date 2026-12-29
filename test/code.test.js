import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as go from '../plugins/go/go.js';
import * as java from '../plugins/java/java.js';
import { renderText } from '../plugins/text/text.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const PLUGINS = path.join(import.meta.dirname, '..', 'plugins');

const JAVA = `package a.b;

/** Docs with { braces } */
@Entity(name = "x")
public class OrderService implements Runnable {
    private static final String S = "{ not a body }";
    private final Runnable r = () -> {
        System.out.println("}");
    };
    static {
        init();
    }

    public OrderService(@Valid long id, final List<String> names) {
        this.id = id;
    }

    @Transactional(timeout = 5)
    public void run() {
        new Thread() {
            void inner() {}
        };
    }
    @SuppressWarnings({"a", "b"})
    abstract int size();

    enum Color {
        RED("r") {
            int code() { return 1; }
        },
        GREEN("g");

        int code() { return 0; }
    }

    record Point(int x, int y) {
        Point {
            check(x);
        }
    }

    <K, V> Map<K, V> pairs(Map<? extends K, V> in, String... rest) {
        String block = """
            text { block }
            """;
        return null;
    }
}
`;

const GO = `package store

// Store keeps { things }.
type Store struct {
	items map[string]int
	tag   string \`db:{tag\` // a brace left open in a raw string
}

type (
	ID     int
	Reader interface {
		Read() error
	}
)

func New(opts ...Option) *Store {
	go func() {
		fmt.Println("}")
	}()
	return &Store{}
}

func (s *Store) Get(key string) (int, error) {
	return s.items[key], nil
}

func handler(cfg struct{ A int }) interface{ Close() } {
	return nil
}

func asm(x int) int
`;

const shape = (found) => found.map((e) => [e.path, e.nameLine, e.open, e.close]);

test('java: types and members with their lines, past braces in strings, text blocks, lambdas, anonymous classes and enum constants', () => {
  assert.deepEqual(shape(java.structure(JAVA)), [
    ['OrderService', 4, 4, 47],
    ['OrderService.OrderService(long, List<String>)', 13, 13, 15],
    ['OrderService.run()', 18, 18, 22],
    ['OrderService.size()', 24, null, null],
    ['OrderService.Color', 26, 26, 33],
    ['OrderService.Color.code()', 32, 32, 32],
    ['OrderService.Point', 35, 35, 39],
    ['OrderService.Point.Point()', 36, 36, 38],
    ['OrderService.pairs(Map<? extends K, V>, String...)', 41, 41, 46],
  ]);
  // the annotation above the class is where it starts, so a comment on it names the class
  assert.equal(java.structure(JAVA)[0].start, 3);
  assert.deepEqual(
    java.structure(JAVA).map((e) => e.level),
    [1, 2, 2, 2, 2, 3, 2, 3, 2],
  );
});

test('go: top-level types, functions and methods, past braces in strings, raw strings, func literals and type literals in a signature', () => {
  assert.deepEqual(shape(go.structure(GO)), [
    ['Store', 3, 3, 6],
    ['ID', 9, null, null],
    ['Reader', 10, 10, 12],
    ['New()', 15, 15, 20],
    ['Store.Get()', 22, 22, 24],
    ['handler()', 26, 26, 28],
    ['asm()', 30, null, null],
  ]);
});

test('a comment location names the member or type it is in, and resolves back to its line', () => {
  for (const [lang, source, cases] of [
    [java, JAVA, [[20, 'OrderService.run() line 20'], [8, 'OrderService line 8'], [1, 'line 1'], [46, 'OrderService.pairs(Map<? extends K, V>, String...) line 46']]],
    [go, GO, [[18, 'New() line 18'], [24, 'Store.Get() line 24'], [1, 'line 1'], [31, 'asm() line 31']]],
  ]) {
    for (const [line, location] of cases) {
      assert.equal(lang.locationOf(source, line), location);
      assert.equal(lang.lineOf(source, location), line);
    }
  }
});

test('an outline entry becomes a heading line, and a fold wraps only the lines between its braces', () => {
  const { html, headings } = renderText(GO, 'store.go', { outline: go.outlineOf(GO) });
  assert.deepEqual(
    headings.map((h) => [h.level, h.text, h.line]),
    [[1, 'type Store', 3], [1, 'type ID', 9], [1, 'type Reader', 10], [1, 'New()', 15], [1, 'Store.Get()', 22], [1, 'handler()', 26], [1, 'asm()', 30]],
  );
  for (const h of headings) assert.match(html, new RegExp(`<h1 id="${h.id}" class="text-line code-entry" data-line="${h.line}"`));
  assert.equal(new Set(headings.map((h) => h.id)).size, headings.length);
  // New(): opens on line 16 (zero-based 15), closes on 21: lines 17 to 20 fold
  assert.match(html, /data-n="16">.*?<\/h1><details class="code-fold" open><summary aria-label="Fold lines 17-20" data-hidden="4"><\/summary><span class="text-line" data-line="16"/);
  assert.match(html, /data-n="20">.*?<\/span><\/details><span class="text-line" data-line="20" data-line-end="21" data-n="21">/);
  // a one-line body has nothing to fold
  assert.ok(!html.includes('aria-label="Fold lines 30-'));
  assert.equal(html.split('<details').length, html.split('</details>').length);
});

test('folds that cross, or entries that share a line, are dropped rather than drawn wrong', () => {
  const source = 'a\nb\nc\nd\ne\nf\n';
  const { html, headings } = renderText(source, 'x.go', {
    outline: {
      entries: [{ level: 1, text: 'first', line: 1 }, { level: 1, text: 'second', line: 1 }, { level: 9, text: 'deep', line: 3 }, { level: 1, text: 'gone', line: 40 }],
      folds: [{ open: 0, close: 3 }, { open: 2, close: 5 }, { open: 0, close: 1 }],
    },
  });
  assert.deepEqual(headings.map((h) => [h.text, h.level]), [['first', 1], ['deep', 6]]);
  assert.equal(html.split('<details').length - 1, 1);
  assert.match(html, /aria-label="Fold lines 2-3"/);
});

test('the java and go styles are the text style and the same code rules', async () => {
  const text = await fs.readFile(path.join(PLUGINS, 'text', 'text.css'), 'utf8');
  const javaCss = await fs.readFile(path.join(PLUGINS, 'java', 'java.css'), 'utf8');
  assert.equal(await fs.readFile(path.join(PLUGINS, 'go', 'go.css'), 'utf8'), javaCss);
  assert.ok(javaCss.startsWith(text));
});

test('a java file opens with its outline, and a comment on it names the method', async (t) => {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-code-')));
  await fs.writeFile(path.join(root, 'OrderService.java'), JAVA);
  await fs.writeFile(path.join(root, 'store.go'), GO);
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  clearTreeCache();
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await plugins.deactivate();
    await fs.rm(root, { recursive: true, force: true });
  });

  const doc = await (await fetch(`${base}/api/file?path=OrderService.java`)).json();
  assert.equal(doc.type, 'java.source');
  assert.equal(doc.editable, true);
  assert.equal(doc.headings[1].text, 'OrderService(long, List<String>)');
  assert.equal((await (await fetch(`${base}/api/file?path=store.go`)).json()).type, 'go.source');

  const added = await fetch(`${base}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ path: 'OrderService.java', line: 15, quote: 'this.id = id;', text: 'validate first', version: doc.version }),
  });
  assert.equal(added.status, 201);
  const file = await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8');
  assert.match(file, /### c_[0-9a-f]+ · OrderService\.OrderService\(long, List<String>\) line 15 · user/);
});
