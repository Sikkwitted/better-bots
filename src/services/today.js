// "Today": what finished, what needs the person, what runs next. A read-only view
// over records the host already keeps; it owns no state and changes nothing.

import { needsPerson } from '../../web/attention-alerts.js';
import { answerOf, busyAgents, describePiece, flat, pieces, workContext } from './finished-work.js';

export const TODAY_WINDOW_MS = 24 * 3_600_000;
const MAX_FINISHED = 20;
const MAX_NEXT = 6;

/** The first line a person would read, without the Markdown around it. */
export function headline(text, max = 180) {
  for (const line of String(text ?? '').split('\n')) {
    const clean = line.replace(/^\s*(?:#+|>|[-*+]|\d+[.)])\s+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)/g, '').trim();
    if (/[\p{L}\p{N}]/u.test(clean)) return flat(clean, max);
  }
  return '';
}

export function buildToday(host) {
  const now = host.clock.now();
  const busy = busyAgents(host);
  const latest = new Map();
  const work = pieces(host);
  for (const piece of work) latest.set(piece.results[0].agent_id, piece);
  const context = workContext(host);

  const finished = [];
  for (const piece of work.reverse()) {
    if (finished.length === MAX_FINISHED) break;
    const last = piece.results.at(-1);
    const agent_id = last.agent_id;
    if (now - Date.parse(last.at) > TODAY_WINDOW_MS) continue;
    if (latest.get(agent_id) === piece && busy.has(agent_id)) continue;
    // The person stopped it themselves; that is not news.
    if (last.status === 'interrupted') continue;
    const routine = piece.lane === 'automation';
    // A chat reply is not a deliverable. Work is a routine, or something that took doing.
    if (!routine && last.status !== 'failed' && !piece.results.some((r) => r.tools?.length)) continue;
    const answer = answerOf(piece, context);
    finished.push({
      ...describePiece(piece, context), routine,
      summary: last.status === 'failed' ? flat(last.error, 180) || 'It stopped before finishing.' : headline(answer) || 'Done, with nothing to report.',
    });
  }
  finished.sort((a, b) => b.at.localeCompare(a.at));

  const needs = [
    ...host.permissions.pendingRequests().map((r) => ({ kind: 'approval', id: r.id, agent_id: r.agent_id, action: r.action, target: r.target, tool: r.tool ?? null, at: r.created_at ?? null })),
    ...host.blockedReports().filter(needsPerson)
      .map((b) => ({ kind: 'blocked', id: b.id, agent_id: b.agent_id, reason: b.reason, detail: flat(b.detail, 180), at: b.created_at })),
    ...host.reconciliation.list().map((r) => ({ kind: 'interrupted', id: r.id, agent_id: r.record?.agent_id ?? null, memory: r.kind === 'memory' })),
  ];

  const upcoming = host.listAutomations().filter((a) => a.enabled !== false && !a.fired && host.registry.has(a.agent_id) && host.deskEnabled(a.agent_id))
    .sort((a, b) => a.due_at.localeCompare(b.due_at));
  return {
    now: host.clock.iso(), finished, needs,
    working: [...busy].filter((id) => host.registry.has(id)),
    next: upcoming.slice(0, MAX_NEXT).map(({ id, agent_id, name, due_at, cron, every_ms, timezone }) => ({ id, agent_id, name, due_at, cron, every_ms, timezone })),
    more_next: Math.max(0, upcoming.length - MAX_NEXT),
  };
}
