// A finished piece of work as a person sees it: the answer, the files it left, who
// checked it, and whether it repeats. Read-only over records the host already keeps.
//
// Bots write these files, so nothing about them is trusted: only files that belong to
// the piece can be opened, links are never followed, and types are read from content.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HostError } from '../core/util.js';
import { workspacePath } from '../tools/computer-tools.js';
import { cleanSchedule } from './team-planner.js';

const MAX_FILES = 8;
const PREVIEW_BYTES = 200_000;
const EXCERPT_CHARS = 420;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const MAX_CHAT_CARDS = 30;
const WRITES = new Set(['SandboxWriteFile', 'SandboxUpdateJson']);

export const flat = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/**
 * One entry per piece of work, oldest first. A checked job is several runs: the draft,
 * the checker's answer, the final reply. They belong to the request that began them.
 */
export function pieces(host) {
  const runs = new Map(host.scheduler.durableRuns().map((run) => [run.id, run]));
  const open = new Map();
  const all = [];
  const of = new Map();
  for (const result of host.visibleResults()) {
    if (result.kind === 'lead_result' || !result.run_id || !host.registry.has(result.agent_id)) continue;
    const run = runs.get(result.run_id);
    // A long job pauses and picks itself up in a new turn. That is the same job.
    const resumed = run?.payload?.kind === 'continue' ? of.get(run.payload.parent_run_id) : null;
    if (resumed) open.set(result.agent_id, resumed);
    else if (result.lane === 'user' || result.lane === 'automation') {
      const piece = { first: run, lane: result.lane, results: [] };
      open.set(result.agent_id, piece);
      all.push(piece);
    }
    of.set(result.run_id, open.get(result.agent_id));
    // Answering a teammate is not something the person asked for.
    open.get(result.agent_id)?.results.push(result);
  }
  return all;
}

export function busyAgents(host) {
  const busy = new Set();
  for (const agent of host.registry.list()) {
    // Work held back by a paused desk is not being worked on.
    const queued = host.scheduler.pendingRuns(agent.id).some((run) => run.lane === 'user' || host.deskEnabled(agent.id));
    if (host.scheduler.activeRun(agent.id) || queued) busy.add(agent.id);
  }
  // Waiting on a checker is still working, even though nothing of its own is running.
  for (const room of host.rooms.list()) {
    if (room.discussion?.status !== 'active' || !room.discussion.peer_message_id) continue;
    const asked = host.messages.get(room.discussion.peer_message_id);
    if (asked) busy.add(asked.sender_id);
  }
  return busy;
}

/** The reads one view needs, done once however many pieces it shows. */
export function workContext(host) {
  const packets = new Map(host.results.readAll().filter((r) => r.kind === 'lead_result' && r.run_id).map((r) => [r.run_id, r]));
  const transcripts = new Map();
  return {
    host, packets,
    entries(id) {
      if (!transcripts.has(id)) transcripts.set(id, host.transcripts.all('agent', id));
      return transcripts.get(id);
    },
  };
}

export function answerOf(piece, context) {
  const last = piece.results.at(-1);
  return context.packets.get(last.run_id)?.conclusion
    ?? context.entries(last.agent_id).filter((e) => e.kind === 'agent_text' && e.run_id === last.run_id).at(-1)?.text
    ?? last.text ?? '';
}

export const titleOf = (piece) => flat(piece.lane === 'automation' ? piece.first?.payload.name : piece.first?.payload.title ?? piece.first?.payload.text, 90) || 'Finished work';

// ---------------------------------------------------------------- files

/** The parts of a workspace path, or null for anything hidden, absolute or climbing. */
function safeParts(rel) {
  const parts = String(rel ?? '').split('/');
  return parts.length && parts.every((p) => p && !p.startsWith('.') && !/[\0\\]/.test(p)) ? parts : null;
}

/**
 * Opens a workspace file for reading, or returns null. A bot owns its folder, so it
 * could leave a link to the keys beside its report: every step must be a real folder,
 * the file must have no second name, and what was opened must be what was checked.
 */
export function openWorkspaceFile(workspace, rel) {
  const parts = safeParts(rel);
  if (!parts) return null;
  let fd = null;
  try {
    const root = fs.realpathSync(workspace);
    const file = path.join(root, ...parts);
    if (fs.realpathSync(file) !== file) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    const opened = process.platform === 'linux' ? fs.realpathSync(`/proc/self/fd/${fd}`) : fs.realpathSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || opened !== file || named.ino !== stat.ino || named.dev !== stat.dev) { fs.closeSync(fd); return null; }
    return { fd, size: stat.size, modified: stat.mtime.toISOString() };
  } catch {
    if (fd !== null) fs.closeSync(fd);
    return null;
  }
}

function readHead(fd, bytes) {
  const buffer = Buffer.alloc(bytes);
  return buffer.subarray(0, fs.readSync(fd, buffer, 0, bytes, 0));
}

/** Text, or null when the bytes are not text. A character cut by the limit is fine. */
function asText(head) {
  if (head.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); } catch { return null; }
}

/** What a file is, from what is in it. The name only chooses between kinds of text. */
export function fileType(name, head) {
  const starts = (...bytes) => bytes.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return { kind: 'image', media: 'image/png' };
  if (starts(0xff, 0xd8, 0xff)) return { kind: 'image', media: 'image/jpeg' };
  if (/^GIF8[79]a/.test(head.toString('latin1', 0, 6))) return { kind: 'image', media: 'image/gif' };
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { kind: 'image', media: 'image/webp' };
  if (head.toString('latin1', 0, 5) === '%PDF-') return { kind: 'pdf', media: 'application/pdf' };
  if (asText(head) === null) return { kind: 'other', media: 'application/octet-stream' };
  const ext = path.extname(name).toLowerCase();
  if (ext === '.html' || ext === '.htm') return { kind: 'page', media: 'text/html; charset=utf-8' };
  return { kind: ext === '.md' || ext === '.markdown' ? 'markdown' : 'text', media: 'text/plain; charset=utf-8' };
}

/** File names a person would read in the answer. Addresses are not files. */
function namedFiles(text) {
  const clean = String(text ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  return [...new Set(clean.match(/[\p{L}\p{N}_/][\p{L}\p{N}_@+./-]*\.[A-Za-z][A-Za-z0-9]{0,4}\b/gu) ?? [])];
}

/** The files a piece left behind: the ones its answer names first, then the rest it saved. */
function filesOf(piece, answer, context) {
  const { host } = context;
  const agent_id = piece.results.at(-1).agent_id;
  const runs = new Set(piece.results.map((r) => r.run_id));
  const saved = new Map();
  let current = null;
  for (const e of context.entries(agent_id)) {
    if (e.kind === 'tool_call') current = runs.has(e.run_id) && WRITES.has(e.name) ? e : null;
    else if (e.kind === 'tool_result' && current && e.name === current.name) {
      const rel = e.result?.ok === true ? workspacePath(e.result.path ?? current.input?.path) : null;
      if (rel) { saved.delete(rel); saved.set(rel, { revision: e.result.revision ?? null, at: e.at }); }
      current = null;
    }
  }
  const desk = host.registry.get(agent_id).profile.desk ?? '';
  const mates = host.registry.list().filter((a) => a.id !== agent_id && (a.profile.desk ?? '') === desk).map((a) => `agents/${a.id}/`);
  const seen = new Set();
  const found = [];
  const add = (rel, named) => {
    if (seen.has(rel) || found.length === MAX_FILES) return Boolean(seen.has(rel));
    const opened = openWorkspaceFile(host.workspace, rel);
    if (!opened) return false;
    try {
      const head = readHead(opened.fd, Math.min(opened.size, 4096));
      const type = fileType(rel, head);
      const excerpt = ['markdown', 'text'].includes(type.kind) ? asText(head).trim().slice(0, EXCERPT_CHARS) : '';
      seen.add(rel);
      found.push({ path: rel, name: rel.split('/').at(-1), ...type, size: opened.size, modified: opened.modified, named, excerpt, saved: saved.get(rel) ?? null });
      return true;
    } finally { fs.closeSync(opened.fd); }
  };
  for (const name of namedFiles(answer)) {
    const rel = workspacePath(name).replace(/^\.?\//, '');
    // A bare name is the bot's own file first, then the shared one, then a teammate's.
    // A full path means exactly that file, whoever else has one by the same name.
    if (name.startsWith('/work/') || name.startsWith('agents/')) { add(rel, true); continue; }
    const own = [...saved.keys()].filter((p) => p === rel || p.endsWith(`/${rel}`)).reverse();
    for (const candidate of [...own, `agents/${agent_id}/${rel}`, rel, ...mates.map((m) => m + rel)]) if (add(candidate, true)) break;
  }
  for (const rel of [...saved.keys()].reverse()) add(rel, false);
  // Two files can share a name; say whose is whose rather than show it twice.
  const owner = (rel) => { const id = rel.match(/^agents\/([^/]+)\//)?.[1]; return id && host.registry.has(id) ? host.registry.get(id).profile.name : 'shared'; };
  for (const file of found) file.label = found.some((f) => f !== file && f.name === file.name) ? `${file.name} (${owner(file.path)})` : file.name;
  return found;
}

// ---------------------------------------------------------------- the piece

/** The checker's last word on this piece, and whether a file changed after it. */
function checkOf(piece, files, host) {
  const runs = new Set(piece.results.map((r) => r.run_id));
  const verdict = host.rooms.list().flatMap((room) => room.verdicts ?? []).filter((v) => runs.has(v.for_run_id))
    .sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!verdict) return null;
  return { result: verdict.result, by: verdict.by, note: verdict.note, at: verdict.at, edited_after: files.some((f) => f.saved && f.saved.at > verdict.at) };
}

function repeatOf(piece, host) {
  const agent_id = piece.results.at(-1).agent_id;
  const { automation_id = null, text } = piece.first?.payload ?? {};
  const same = host.listAutomations().find((a) => a.agent_id === agent_id && a.enabled !== false && (a.cron || a.every_ms) && (a.id === automation_id || a.text === text));
  return same ? { id: same.id, cron: same.cron, every_ms: same.every_ms, timezone: same.timezone, paused: !host.deskEnabled(agent_id) } : null;
}

/** Only a request that stands on its own words can be asked again. */
const canRepeat = (piece) => Boolean(piece.first?.payload.text?.trim()) && !piece.first.payload.attachments?.length;

export function describePiece(piece, context) {
  const last = piece.results.at(-1);
  const answer = answerOf(piece, context);
  const files = filesOf(piece, answer, context);
  const { host } = context;
  return {
    id: last.run_id, agent_id: last.agent_id, at: last.at, title: titleOf(piece), ok: last.status !== 'failed',
    files: files.map(({ saved, ...file }) => file),
    check: checkOf(piece, files, host), repeats: repeatOf(piece, host), can_repeat: canRepeat(piece),
  };
}

function find(host, runId) {
  const piece = pieces(host).find((p) => p.results.some((r) => r.run_id === runId));
  if (!piece) throw new HostError('run_not_found', 'That piece of work is no longer here.');
  return piece;
}

/** Everything the reading view shows. */
export function readWork(host, runId) {
  const piece = find(host, runId);
  const context = workContext(host);
  const answer = answerOf(piece, context);
  const saved = new Map(filesOf(piece, answer, context).map((f) => [f.path, f.saved]));
  const item = describePiece(piece, context);
  for (const file of item.files) {
    const opened = openWorkspaceFile(host.workspace, file.path);
    if (!opened) continue;
    try {
      if (file.kind === 'markdown' || file.kind === 'text') {
        file.text = asText(readHead(opened.fd, Math.min(opened.size, PREVIEW_BYTES))) ?? '';
        file.cut = opened.size > PREVIEW_BYTES;
      }
      // The same file may have been written again since, by a later run or another bot.
      const revision = saved.get(file.path)?.revision;
      file.changed = Boolean(revision && opened.size <= MAX_HASH_BYTES && createHash('sha256').update(readHead(opened.fd, opened.size)).digest('hex') !== revision);
    } finally { fs.closeSync(opened.fd); }
  }
  return {
    ...item, text: answer, error: piece.results.at(-1).status === 'failed' ? String(piece.results.at(-1).error ?? '') : null,
    request: piece.first?.payload.text ?? '', desk_enabled: host.deskEnabled(item.agent_id),
  };
}

/** One file of one piece, opened. The caller closes it. Anything else is not found. */
export function openWorkFile(host, runId, rel) {
  const piece = find(host, runId);
  const context = workContext(host);
  const file = filesOf(piece, answerOf(piece, context), context).find((f) => f.path === rel);
  const opened = file && openWorkspaceFile(host.workspace, file.path);
  if (!opened) throw new HostError('file_not_found', 'That file is no longer here.');
  return { ...file, ...opened };
}

/** Cards for one bot's conversation: finished work that left a file or was checked. */
export function workInChat(host, agentId) {
  const mine = pieces(host).filter((p) => p.results[0].agent_id === agentId).slice(-MAX_CHAT_CARDS);
  if (busyAgents(host).has(agentId)) mine.pop();
  const context = workContext(host);
  return mine.filter((p) => p.results.at(-1).status === 'completed').map((p) => describePiece(p, context)).filter((w) => w.files.length || w.check);
}

/** Do the same request again on a schedule. Asking twice changes nothing. */
export function repeatWork(host, { run_id, cron, timezone }) {
  const piece = find(host, run_id);
  const made = repeatOf(piece, host);
  if (made) return { repeats: made, already: true };
  if (!canRepeat(piece)) throw new HostError('cannot_repeat', 'This one had a picture attached, so it can’t be repeated on its own.');
  const schedule = cleanSchedule(cron, timezone, host.clock.iso());
  if (!schedule) throw new HostError('bad_cron', 'Choose when it should run.');
  host.scheduleAutomation({ agent_id: piece.results.at(-1).agent_id, name: flat(titleOf(piece), 60), text: piece.first.payload.text, cron: schedule, timezone });
  return { repeats: repeatOf(piece, host), already: false };
}
