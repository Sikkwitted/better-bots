// "Today": what finished, what needs the person, what runs next. A read-only view
// over records the host already keeps; it owns no state and changes nothing.

export const TODAY_WINDOW_MS = 24 * 3_600_000;
const MAX_FINISHED = 20;
const MAX_NEXT = 6;
// A site refusing a bot is the bot's problem. These are only ever cleared by a person.
const ONLY_A_PERSON = new Set(['captcha', 'login', 'payment', 'consent']);

const flat = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/** The first line a person would read, without the Markdown around it. */
export function headline(text, max = 180) {
  for (const line of String(text ?? '').split('\n')) {
    const clean = line.replace(/^\s*(?:#+|>|[-*+]|\d+[.)])\s+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)/g, '').trim();
    if (/[\p{L}\p{N}]/u.test(clean)) return flat(clean, max);
  }
  return '';
}

/**
 * One entry per piece of work. A checked job is several runs: the draft, the
 * checker's answer, the final reply. They belong to the request that began them.
 */
function pieces(host) {
  const runs = new Map(host.scheduler.durableRuns().map((run) => [run.id, run]));
  const open = new Map();
  const all = [];
  for (const result of host.visibleResults()) {
    if (result.kind === 'lead_result' || !result.run_id || !host.registry.has(result.agent_id)) continue;
    if (result.lane === 'user' || result.lane === 'automation') {
      const piece = { first: runs.get(result.run_id), lane: result.lane, results: [] };
      open.set(result.agent_id, piece);
      all.push(piece);
    }
    // Answering a teammate is not something the person asked for.
    open.get(result.agent_id)?.results.push(result);
  }
  return all;
}

function busyAgents(host) {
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

export function buildToday(host) {
  const now = host.clock.now();
  const busy = busyAgents(host);
  const latest = new Map();
  const work = pieces(host);
  for (const piece of work) latest.set(piece.results[0].agent_id, piece);
  const packets = new Map(host.results.readAll().filter((r) => r.kind === 'lead_result' && r.run_id).map((r) => [r.run_id, r]));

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
    const answer = packets.get(last.run_id)?.conclusion
      ?? host.transcripts.all('agent', agent_id).filter((e) => e.kind === 'agent_text' && e.run_id === last.run_id).at(-1)?.text
      ?? last.text;
    finished.push({
      id: last.run_id, agent_id, at: last.at, routine,
      title: flat(routine ? piece.first?.payload.name : piece.first?.payload.title ?? piece.first?.payload.text, 90) || 'Finished work',
      ok: last.status !== 'failed',
      summary: last.status === 'failed' ? flat(last.error, 180) || 'It stopped before finishing.' : headline(answer) || 'Done, with nothing to report.',
    });
  }
  finished.sort((a, b) => b.at.localeCompare(a.at));

  const needs = [
    ...host.permissions.pendingRequests().map((r) => ({ kind: 'approval', id: r.id, agent_id: r.agent_id, action: r.action, target: r.target, tool: r.tool ?? null, at: r.created_at ?? null })),
    ...host.blockedReports().filter((b) => !b.automatic || ONLY_A_PERSON.has(b.reason))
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
