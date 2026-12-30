// Quick ask: hand one bot one request from anywhere, then find out how it went. The
// answer is small on purpose, because a notification is all that will show it.

import { HostError } from '../core/util.js';
import { answerOf, flat, pieces, workContext } from './finished-work.js';
import { isCheckerRoom } from './room-orchestrator.js';
import { headline } from './today.js';

/** Who can be asked: the bots that report to a person first, checkers never. */
export function askable(host) {
  const checkers = new Set(host.rooms.list().filter(isCheckerRoom).flatMap((room) => room.member_ids));
  return host.registry.list().filter((a) => !checkers.has(a.id))
    .sort((a, b) => Number(Boolean(b.profile.lead)) - Number(Boolean(a.profile.lead)))
    .map((a) => ({ id: a.id, name: a.profile.name, desk: a.profile.desk ?? '' }));
}

export function quickAsk(host, { agent_id, text, via = null }) {
  if (typeof text !== 'string' || !text.trim()) throw new HostError('bad_prompt', 'Type what you want done.');
  const run = host.userRequest({ agent_id, text: text.trim(), via: via === 'desktop' ? 'desktop' : null });
  return { run_id: run.id, agent_id, name: host.registry.get(agent_id).profile.name };
}

/** Whether a bot is still on this piece: another turn of it, a check, or an answer on its way. */
function stillOn(piece, host) {
  const agent_id = piece.results[0].agent_id;
  const mine = new Set(piece.results.map((r) => r.run_id));
  const turns = [host.scheduler.activeRun(agent_id), ...host.scheduler.pendingRuns(agent_id)].filter(Boolean);
  if (turns.some((run) => (run.payload?.kind === 'continue' ? mine.has(run.payload.parent_run_id) : run.lane === 'agent'))) return true;
  if (host.messages.pending(agent_id).length) return true;
  return host.rooms.list().some((room) => room.discussion?.status === 'active' && room.discussion.peer_message_id
    && host.messages.get(room.discussion.peer_message_id)?.sender_id === agent_id);
}

/** working, needs_you, done, failed or stopped, with one line a person can read. */
export function askStatus(host, runId) {
  const run = host.scheduler.durableRuns().find((r) => r.id === runId);
  if (!run || run.lane !== 'user' || !host.registry.has(run.agent_id)) throw new HostError('run_not_found', 'That request is no longer here.');
  const base = { run_id: runId, agent_id: run.agent_id, name: host.registry.get(run.agent_id).profile.name, title: flat(run.payload.text, 90) };
  const all = pieces(host);
  const piece = all.find((p) => p.results.some((r) => r.run_id === runId));
  const current = piece && all.findLast((p) => p.results[0].agent_id === run.agent_id) === piece;
  if (!piece || (current && stillOn(piece, host))) {
    const waiting = host.permissions.pendingRequests().some((r) => r.agent_id === run.agent_id);
    if (!piece && run.status === 'cancelled') return { ...base, state: 'stopped', text: 'It was stopped.' };
    return { ...base, state: waiting ? 'needs_you' : 'working', text: waiting ? 'It needs your OK to go on.' : 'Working on it.' };
  }
  const last = piece.results.at(-1);
  if (last.status === 'interrupted') return { ...base, state: 'stopped', text: 'It was stopped.' };
  if (last.status === 'failed') return { ...base, state: 'failed', work_id: last.run_id, text: flat(last.error, 180) || 'It stopped before finishing.' };
  return { ...base, state: 'done', work_id: last.run_id, text: headline(answerOf(piece, workContext(host))) || 'Done.' };
}
