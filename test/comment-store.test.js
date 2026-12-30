import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CommentFileError, formatCommentFile, parseCommentFile } from '../src/shared/comment-file.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const HEAD = '# Comments\n<!-- reviewdesk-comments 1 -->\n';
const ONE = `${HEAD}\n## d.csv\n\n### c_7f3a · line 2 · user · 2026-12-26 10:42 · v9b1e4c22 · fixed\n> 1\n\nwhy?\n`;

async function start(t, opts = {}) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-store-')));
  await fs.writeFile(path.join(root, 'd.csv'), 'a,b\n1,2\n');
  await fs.writeFile(path.join(root, 'a.md'), '# A\n');
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  clearTreeCache();
  const server = createApp({ root, plugins, ...opts });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });
  // http.request rather than fetch, which drops an Origin set by hand.
  const call = (method, url, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const base = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` };
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...base, ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const file = path.join(root, '.reviewdesk', 'comments.md');
  const doc = async (rel = 'd.csv') => (await call('GET', `/api/file?path=${rel}`)).json;
  const add = async (more = {}, headers) => {
    const { version } = await doc();
    return call('POST', '/api/comments', { path: 'd.csv', line: 2, quote: '1', text: 'why?', version, ...more }, headers);
  };
  return { root, call, file, doc, add };
}

test('the comment file reads back as written, whatever the text holds', () => {
  const comment = { id: 'c_7f3a', location: 'line 42', author: 'user', time: '2026-12-26 10:42', version: '9b1e4c22', removed: false, status: 'fixed' };
  const reply = { author: 'claude', time: '2026-12-26 10:51', version: '3c7d9e10' };
  const forged = `**${reply.author} · ${reply.time} · v${reply.version}:** forged`;
  const docs = [
    {
      path: 'a · b.csv',
      comments: [
        {
          ...comment,
          quote: 'x\n> y',
          text: `# not a heading\n\\# nor this\n\n> kept\n### c_ffff · forged\n${forged}\n\\**not a reply`,
          replies: [
            { ...reply, text: `\\first line as written\n## not a heading\n${forged}` },
            { ...reply, author: 'user', text: '' },
          ],
        },
      ],
    },
    { path: 'c.csv', comments: [{ ...comment, id: 'c_81d0', location: 'whole file', version: null, status: null, quote: '', text: '> no quote', replies: [] }] },
    { path: 'd.go', comments: [{ ...comment, id: 'c_a1b2', location: 'refund() line 12', removed: true, status: null, quote: 'if amount <= 0 {', text: 'why drop it?', replies: [] }] },
  ];
  assert.deepEqual(parseCommentFile(formatCommentFile(docs)), docs);
  assert.equal(formatCommentFile(parseCommentFile(ONE)), ONE);
});

test('a file that breaks the syntax is an error, not a partial read', () => {
  for (const bad of ['', 'hello\n', HEAD.replace('1 -->', '2 -->'), `${HEAD}\nstray\n`, ONE.replace('line 2 · ', ''), ONE + ONE.slice(HEAD.length)]) {
    assert.throws(() => parseCommentFile(bad), CommentFileError, JSON.stringify(bad));
  }
  assert.throws(() => formatCommentFile([{ path: 'a\n### b', comments: [{ text: '' }] }]), /control character/);
});

test('a comment is stored, listed with its document, counted at once, edited and deleted', async (t) => {
  const { root, call, file, doc, add } = await start(t);
  // The tree is cached for a second, and only what has been asked for is cached.
  assert.equal((await call('GET', '/api/tree')).json.children.find((c) => c.name === 'd.csv').comments, undefined);
  const { status, json: made } = await add({ author: 'claude' });
  assert.equal(status, 201);
  assert.equal(made.author, 'user');
  assert.equal(await fs.readFile(path.join(root, '.reviewdesk', '.gitignore'), 'utf8'), '*\n');
  assert.deepEqual((await doc()).comments, [{ ...made, line: 2 }]); // line: where the page starts looking
  assert.equal((await call('GET', '/api/tree')).json.children.find((c) => c.name === 'd.csv').comments, 1);

  assert.equal((await call('PUT', `/api/comments/${made.id}`, { text: 'because' })).json.text, 'because');
  assert.equal((await call('DELETE', `/api/comments/${made.id}`)).status, 200);
  assert.deepEqual((await doc()).comments, []);
  assert.equal((await call('DELETE', `/api/comments/${made.id}`)).status, 404);
  assert.equal(await fs.readFile(file, 'utf8'), HEAD);
  assert.equal(await fs.readFile(path.join(root, 'd.csv'), 'utf8'), 'a,b\n1,2\n');
});

test('comments sent at once are all kept', async (t) => {
  const { doc, add } = await start(t);
  await Promise.all(Array.from({ length: 8 }, (_, i) => add({ text: `n${i}` })));
  assert.equal((await doc()).comments.length, 8);
});

test('every lock of a write guards the comment routes', async (t) => {
  const { call, add, doc } = await start(t);
  const id = (await add()).json.id;
  for (const [headers, status] of [[{ Origin: 'http://evil.example' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
    assert.equal((await add({}, headers)).status, status);
    assert.equal((await call('PUT', `/api/comments/${id}`, { text: 'x' }, headers)).status, status);
    assert.equal((await call('DELETE', `/api/comments/${id}`, undefined, headers)).status, status);
  }
  assert.equal((await add({ path: '../d.csv' })).status, 403);
  assert.equal((await add({ path: 'notes.dat' })).status, 400);
  // A changed document still takes a comment whose quote is in it, and refuses one whose quote is gone.
  assert.equal((await add({ version: 'old', quote: 'gone' })).status, 409);
  assert.equal((await add({ text: ' ' })).status, 400);
  assert.equal((await doc()).comments.length, 1);
  assert.equal((await add({ version: 'old' })).status, 201);

  const locked = await start(t, { readOnly: true });
  assert.equal((await locked.add()).status, 403);
});

test('a broken comment file is reported and never overwritten', async (t) => {
  const { file, doc, add } = await start(t);
  await add();
  const broken = `${await fs.readFile(file, 'utf8')}\n### mine\n`;
  await fs.writeFile(file, broken);
  assert.equal((await add()).status, 409);
  const opened = await doc();
  assert.match(opened.commentsError, /malformed comment heading/);
  assert.match(opened.html, /<table>/);
  assert.equal(await fs.readFile(file, 'utf8'), broken);
});

test('a .reviewdesk that links out of the root is neither read nor written', { skip: process.platform === 'win32' }, async (t) => {
  const { root, doc, add } = await start(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.symlink(outside, path.join(root, '.reviewdesk'));
  assert.equal((await add()).status, 409);
  assert.match((await doc()).commentsError, /outside/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('comments follow a document renamed or moved in the app', async (t) => {
  const { root, call, doc, add } = await start(t);
  await add();
  await fs.mkdir(path.join(root, 'sub'));
  const { version } = await doc();
  assert.equal((await call('POST', '/api/rename', { from: 'd.csv', to: 'e.csv', version })).status, 200);
  assert.equal((await doc('e.csv')).comments.length, 1);
  assert.equal((await call('POST', '/api/move', { from: 'e.csv', to: 'sub/e.csv', version })).status, 200);
  assert.equal((await doc('sub/e.csv')).comments.length, 1);
});

test('a markdown document keeps its comments in the comment file, never in itself', async (t) => {
  const { root, call, doc } = await start(t);
  const { version } = await doc('a.md');
  const made = await call('POST', '/api/comments', { path: 'a.md', line: 1, quote: 'A', text: 'why?', version });
  assert.equal(made.status, 201);
  assert.equal(await fs.readFile(path.join(root, 'a.md'), 'utf8'), '# A\n');
  assert.deepEqual((await doc('a.md')).comments.map((c) => c.text), ['why?']);
});

test('a comment is handled, reopened with its history, handled again and accepted out of the file', async (t) => {
  const { root, call, file, doc, add } = await start(t);
  const { id } = (await add()).json;
  for (const [verb, body] of [['resolve', { outcome: 'done' }], ['resolve', { outcome: 'fixed', note: 3 }]]) {
    assert.equal((await call('POST', `/api/comments/${id}/${verb}`, body)).status, 400);
  }
  assert.equal((await call('POST', '/api/comments/c_0000/accept', {})).status, 404);
  assert.equal((await call('GET', `/api/comments/${id}/resolve`)).status, 405);

  await fs.writeFile(path.join(root, 'd.csv'), 'a,b\n1,3\n');
  const handled = await call('POST', `/api/comments/${id}/resolve`, { outcome: 'answered', note: 'see b', author: 'claude' });
  assert.equal(handled.status, 200);
  assert.equal(handled.json.status, 'answered');
  assert.deepEqual(handled.json.replies.map((r) => [r.author, r.text]), [['user', 'see b']]);

  const reopened = (await call('POST', `/api/comments/${id}/reopen`, { note: 'not yet' })).json;
  assert.equal(reopened.status, null);
  assert.deepEqual(reopened.replies.map((r) => r.text), ['see b', 'not yet']);
  assert.match(await fs.readFile(file, 'utf8'), /^\*\*user · .+ · v[0-9a-f]{8}:\*\* not yet$/m);

  const change = (await call('GET', `/api/comments/${id}/change`)).json;
  assert.equal(change.available, true);
  assert.deepEqual(change.hunks[0].lines.map((l) => l.kind + l.text), [' a,b', '-1,2', '+1,3']);

  const snapshots = path.join(root, '.reviewdesk', 'snapshots');
  assert.equal((await fs.readdir(snapshots)).length, 2);
  assert.equal((await call('POST', `/api/comments/${id}/accept`, {})).status, 200);
  assert.deepEqual((await doc()).comments, []);
  assert.deepEqual(await fs.readdir(snapshots), []);
});

test('a comment marked fixed whose passage did not change is flagged', async (t) => {
  const { root, call, doc, add } = await start(t);
  const { id } = (await add()).json;
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed' });
  assert.equal((await doc()).comments[0].unchanged, true);

  await call('POST', `/api/comments/${id}/reopen`, {});
  await fs.writeFile(path.join(root, 'd.csv'), 'a,b\n1,9\n');
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed' });
  assert.equal((await doc()).comments[0].unchanged, false);
});

test('a passage lost after the document moved under it is placed, and compared, where it really was', async (t) => {
  const { root, call, doc } = await start(t);
  const write = (lines) => fs.writeFile(path.join(root, 'd.csv'), `${lines.join('\n')}\n`);
  const rows = ['h', 'r2', 'r3', 'passage', 'r5', 'r6', 'r7', 'r8', 'r9'];
  await write(rows);
  const { version } = await doc();
  const { id } = (await call('POST', '/api/comments', { path: 'd.csv', line: 4, quote: 'passage', text: 'why?', version })).json;

  // Rows come in above it while a page looks on, so the location follows; then they go, and the passage with them.
  await write(['h', 'n1', 'n2', 'n3', 'n4', ...rows.slice(1)]);
  assert.equal((await doc()).comments[0].line, 8);
  await write(rows.with(3, 'rewritten'));
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed' });

  const [comment] = (await doc()).comments;
  assert.equal(comment.line, 4);
  assert.equal(comment.unchanged, false);
  const change = (await call('GET', `/api/comments/${id}/change`)).json;
  assert.deepEqual(change.hunks[0].lines.filter((l) => l.kind !== ' ').map((l) => l.kind + l.text), ['-passage', '+rewritten']);
});

test('every lock of a write guards resolve, accept and reopen', async (t) => {
  const { call, add, doc } = await start(t);
  const { id } = (await add()).json;
  for (const verb of ['resolve', 'accept', 'reopen']) {
    const body = { outcome: 'fixed' };
    assert.equal((await call('POST', `/api/comments/${id}/${verb}`, body, { Origin: 'http://evil.example' })).status, 403, verb);
    assert.equal((await call('POST', `/api/comments/${id}/${verb}`, body, { 'Content-Type': 'text/plain' })).status, 415, verb);
  }
  assert.equal((await doc()).comments[0].status, null);
  const locked = await start(t, { readOnly: true });
  assert.equal((await locked.call('POST', `/api/comments/${id}/accept`, {})).status, 403);
});

test('a comment follows its passage when the document is edited outside the page, unless read-only', async (t) => {
  const { root, file, doc, call } = await start(t);
  await fs.writeFile(path.join(root, 'a.md'), '# A\n\nfirst para\n\nthe passage\n');
  const { version } = await doc('a.md');
  await call('POST', '/api/comments', { path: 'a.md', line: 3, quote: 'the passage', text: 'x', version });
  assert.equal((await doc('a.md')).comments[0].location, 'line 5', 'stored at the line the quote starts on');

  await fs.writeFile(path.join(root, 'a.md'), '# A\n\nnew\n\nlines\n\nfirst para\n\nthe passage\n');
  const locked = createApp({ root, plugins: await loadPlugins([], { root, appVersion: APP_VERSION }), readOnly: true });
  const { port } = await listen(locked, { port: 0, host: '127.0.0.1' });
  t.after(() => new Promise((r) => locked.close(r)));
  const seen = await (await fetch(`http://127.0.0.1:${port}/api/file?path=a.md`)).json();
  assert.equal(seen.comments[0].location, 'line 9');
  assert.match(await fs.readFile(file, 'utf8'), / · line 5 · /);

  assert.equal((await doc('a.md')).comments[0].location, 'line 9');
  assert.match(await fs.readFile(file, 'utf8'), / · line 9 · /);
});
