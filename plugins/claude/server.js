// The reviewdesk half of the dock's Claude plugin. It reads the status file the dock
// rewrites every 2 seconds and tells the page what changed; a request from the
// page becomes one "reviewdesk-plugin:" line on stdout, which the dock reads. The dock
// answers through the same status file, by the request's id, and asks this half
// for things through its calls list, answered by a "reply" line.
//
// The comments to send are this half's to pick: only comments made while it ran
// (a cloned repo can arrive with a comment file already full, and a comment that
// reaches Claude reads as the user speaking), open, and not sent since they were
// last opened. Which ids it saw made and which it sent are kept in the status
// file's folder, which belongs to the dock and is never served.
import crypto from 'node:crypto';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createReview } from './review.js';

const POLL_MS = 500;
// The dock rewrites the file every 2 seconds; three missed beats mean it is gone.
const STALE_MS = 10_000;
const PROMPT_MAX = 32 * 1024;
const STATES = new Set(['idle', 'running', 'waiting', 'done']);
const RESULTS = new Set(['accepted', 'rejected', 'dropped']);
const MAX_REQUESTS = 20;
const LEDGER = 'comments.json';
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OUTCOMES = new Set(['fixed', 'answered', 'declined']);

const str = (v, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : null);

/** Only the fields the page uses, in the shapes it expects, whatever the file holds. */
function clean(status, now) {
  if (!status || typeof status !== 'object') return { connected: false };
  const connected = Number.isFinite(status.updatedAt) && now - status.updatedAt < STALE_MS;
  const requests = Array.isArray(status.requests) ? status.requests.slice(-MAX_REQUESTS) : [];
  return {
    connected,
    state: STATES.has(status.state) ? status.state : 'idle',
    busy: status.busy === true,
    canStop: status.canStop === true,
    turnStartedAt: Number.isFinite(status.turnStartedAt) ? status.turnStartedAt : null,
    // what the dock counts beside the comments: files edited in the browser
    pendingComments: Number.isInteger(status.pendingComments) && status.pendingComments > 0 ? status.pendingComments : 0,
    lastReply: str(status.lastReply, 1024),
    requests: requests
      .filter((r) => r && typeof r.id === 'string' && RESULTS.has(r.result))
      .map((r) => ({ id: str(r.id, 64), type: str(r.type, 32), result: r.result, reason: str(r.reason) })),
  };
}

export async function activate(api) {
  const file = api.options.status;
  if (!file) throw new Error('needs --plugin-opt claude.status=<path of the status file>');

  let raw = null;
  let parsed = null;
  let current = clean(null, Date.now());
  let emitted = null;
  const folder = path.dirname(file);
  const ledgerPath = path.join(folder, LEDGER);
  const review = createReview(api, folder);
  await review.restore();
  api.diffs.onDone((items) => review.done(items));

  // own: ids made while this half ran. sent: id --> how many replies it had when
  // it went to Claude; a reopen adds one, which makes it due again.
  const ledger = { own: new Set(), sent: new Map() };
  try {
    const kept = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    for (const id of kept.own ?? []) if (typeof id === 'string') ledger.own.add(id);
    for (const [id, n] of Object.entries(kept.sent ?? {})) if (Number.isInteger(n)) ledger.sent.set(id, n);
  } catch {
    // none yet, or unreadable: every comment already there counts as planted
  }
  const known = new Set((await api.comments.list()).flatMap((d) => d.comments.map((c) => c.id)));
  let pending = [];
  let toldDock = null;
  // request id --> [comment id, replies] it carried, marked sent once the dock accepts it
  const inFlight = new Map();
  const handledCalls = new Set();
  // The dock keeps listing calls it made, so the ones already in the file were
  // answered by the reviewdesk before this one. Run again, a send would match
  // that send's accepted request and mark comments sent that Claude never got.
  try {
    const before = JSON.parse(await fs.readFile(file, 'utf8'));
    for (const call of Array.isArray(before?.calls) ? before.calls : []) if (typeof call?.id === 'string') handledCalls.add(call.id);
  } catch {
    // no status file yet: nothing was asked before
  }

  // One write at a time: two would rename the same temporary file.
  let saving = Promise.resolve();
  const saveLedger = () => {
    const write = async () => {
      const body = JSON.stringify({ own: [...ledger.own], sent: Object.fromEntries(ledger.sent) });
      await fs.writeFile(`${ledgerPath}.tmp`, body);
      await fs.rename(`${ledgerPath}.tmp`, ledgerPath);
    };
    saving = saving.then(write, write);
    return saving;
  };

  const recount = async () => {
    let docs;
    try {
      docs = await api.comments.list();
    } catch {
      return; // a broken comment file: the page reports it, and nothing is due until it is fixed
    }
    const ids = new Set();
    let grew = false;
    for (const { comments } of docs) {
      for (const c of comments) {
        ids.add(c.id);
        if (!known.has(c.id) && !ledger.own.has(c.id)) {
          ledger.own.add(c.id);
          grew = true;
        }
      }
    }
    for (const id of ledger.own) if (!ids.has(id)) ledger.own.delete(id), ledger.sent.delete(id), (grew = true);
    pending = docs.flatMap(({ path: rel, comments }) =>
      comments
        .filter((c) => ledger.own.has(c.id) && c.status === null && ledger.sent.get(c.id) !== c.replies.length)
        .map((c) => ({ ...c, path: rel })),
    );
    if (grew) await saveLedger().catch((err) => api.log.warn(`comments ledger: ${err.message}`));
    await refresh();
  };
  api.comments.onDidChange(() => void recount());

  const refresh = async () => {
    try {
      const text = await fs.readFile(file, 'utf8');
      if (text !== raw) {
        raw = text;
        parsed = JSON.parse(text);
      }
    } catch {
      raw = null;
      parsed = null;
    }
    // Judged against the clock on every beat, not only when the file changes:
    // a dock that died stops changing it, and that silence is the news.
    current = clean(parsed, Date.now());
    await settle(parsed);
    if (current.connected) current.pendingComments += pending.length;
    // The dock shows the count in the CLI too, and cannot read the comment file.
    if (current.connected && pending.length !== toldDock) {
      toldDock = pending.length;
      api.host.notify('pending', { id: crypto.randomBytes(9).toString('base64url'), count: pending.length });
    }
    const next = JSON.stringify(current);
    if (next === emitted) return;
    emitted = next;
    api.events.emit('status', current, { retain: true });
  };

  /** The dock's answers to sends, and its calls, as they appear in the status file. */
  async function settle(status) {
    for (const r of current.requests ?? []) {
      const carried = inFlight.get(r.id);
      if (!carried) continue;
      inFlight.delete(r.id);
      if (r.result !== 'accepted') continue;
      for (const [id, replies] of carried) ledger.sent.set(id, replies);
      pending = pending.filter((c) => ledger.sent.get(c.id) !== c.replies.length);
      await saveLedger().catch((err) => api.log.warn(`comments ledger: ${err.message}`));
    }
    const calls = Array.isArray(status?.calls) ? status.calls.slice(-MAX_REQUESTS) : [];
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !ID_RE.test(call.id) || handledCalls.has(call.id)) continue;
      handledCalls.add(call.id);
      void answerCall(call);
    }
  }

  async function answerCall(call) {
    const reply = (data) => api.host.notify('reply', { id: call.id, ...data });
    try {
      if (call.type === 'send') return await sendComments(call.id, typeof call.text === 'string' ? call.text : '');
      if (call.type === 'show-diff') return reply({ ok: true, result: await review.show(call) });
      if (call.type === 'clear-diff') return reply({ ok: true, result: await review.clear(call) });
      if (call.type !== 'resolve') return reply({ ok: false, error: `unknown call ${String(call.type).slice(0, 32)}` });
      // Claude may handle only what it was sent: a planted comment never reached it.
      if (!ledger.sent.has(call.comment)) return reply({ ok: false, error: `comment ${String(call.comment).slice(0, 32)} was not sent to Claude` });
      if (!OUTCOMES.has(call.outcome)) return reply({ ok: false, error: 'outcome must be fixed, answered or declined' });
      const note = typeof call.note === 'string' ? call.note.slice(0, PROMPT_MAX) : '';
      const handled = await api.comments.resolve(call.comment, { outcome: call.outcome, note });
      if (!handled) return reply({ ok: false, error: `comment ${call.comment} is gone` });
      ledger.sent.set(call.comment, handled.replies.length);
      return reply({ ok: true });
    } catch (err) {
      return reply({ ok: false, error: String(err?.message ?? err).slice(0, 300) });
    }
  }

  /**
   * The due comments go to the dock in a file beside the status file, named by
   * the request, since a long review would not fit on one stdout line.
   */
  async function sendComments(id, text) {
    const batch = pending.map(({ id: cid, path: rel, location, quote, text: said, replies, author, removed }) => ({
      id: cid,
      path: rel,
      // a file of a reviewed repo, which Claude knows by its own path
      ...(review.fileOf(rel) && { file: review.fileOf(rel) }),
      location,
      quote,
      ...(removed && { removed: true }),
      text: said,
      author,
      replies,
    }));
    const target = path.join(folder, `batch-${id}.json`);
    await fs.writeFile(`${target}.tmp`, JSON.stringify({ comments: batch }));
    await fs.rename(`${target}.tmp`, target);
    inFlight.set(id, batch.map((c) => [c.id, c.replies.length]));
    api.host.notify('send-comments', { id, ...(text ? { text } : {}) });
  }

  await recount();
  const timer = setInterval(() => void refresh(), POLL_MS);
  api.subscriptions.push({ dispose: () => clearInterval(timer) });
  // The poll stays for the clock check; the watch brings a rewrite in at once.
  // The dock renames over the file, so the folder is watched, not the file.
  watchFolder(path.dirname(file), false, (name) => name === path.basename(file) && void refresh());

  // Nobody reads stdout when the dock is gone, so a request then would vanish.
  const send = (type, data = {}) => {
    if (!current.connected) {
      throw Object.assign(new Error('Không có Claude Code nối với reviewdesk này'), { status: 503 });
    }
    const id = crypto.randomBytes(9).toString('base64url');
    api.host.notify(type, { ...data, id });
    return { id };
  };

  function watchFolder(dir, recursive, onName) {
    try {
      const watcher = watch(dir, { recursive }, (_event, name) => onName(name === null ? null : String(name)));
      watcher.on('error', (err) => api.log.warn(`watch ${dir}: ${err.message}`));
      api.subscriptions.push({ dispose: () => watcher.close() });
    } catch (err) {
      api.log.warn(`watch ${dir}: ${err.message}`);
    }
  }

  api.subscriptions.push(
    api.routes.register({
      method: 'POST',
      path: 'prompt',
      payload: true,
      writes: false,
      handler: ({ body }) => {
        if (typeof body.text !== 'string' || body.text.trim() === '') {
          throw Object.assign(new Error('Prompt trống'), { status: 400 });
        }
        if (body.text.length > PROMPT_MAX) throw Object.assign(new Error('Prompt dài quá 32 KiB'), { status: 413 });
        return send('prompt', { text: body.text });
      },
    }),
    api.routes.register({
      method: 'POST',
      path: 'send-comments',
      // the prompt box's text rides along, appended after the comments
      payload: true,
      writes: false,
      handler: async ({ body }) => {
        if (body.text !== undefined && typeof body.text !== 'string') {
          throw Object.assign(new Error('text phải là chuỗi'), { status: 400 });
        }
        const text = body.text?.trim() ?? '';
        if (text.length > PROMPT_MAX) throw Object.assign(new Error('Prompt dài quá 32 KiB'), { status: 413 });
        if (!current.connected) throw Object.assign(new Error('Không có Claude Code nối với reviewdesk này'), { status: 503 });
        const id = crypto.randomBytes(9).toString('base64url');
        await sendComments(id, text);
        return { id };
      },
    }),
    api.routes.register({ method: 'POST', path: 'stop', writes: false, handler: () => send('stop') }),
    api.routes.register({
      method: 'POST',
      path: 'seen',
      writes: false,
      handler: ({ body }) => {
        if (typeof body.path !== 'string') throw Object.assign(new Error('Thiếu path'), { status: 400 });
        return send('seen', { path: body.path.slice(0, 1024) });
      },
    }),
    api.routes.register({ method: 'GET', path: 'status', handler: () => current }),
  );
}
