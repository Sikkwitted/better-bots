// The live team view: who is at which desk, what they are doing, what just changed
// hands, and what the checker decided. Read-only, over records the host already keeps.

import { isCheckerRoom } from './room-orchestrator.js';

const MAX_HANDOFFS = 6;
const RECENT_MS = 6 * 3_600_000;

const flat = (text, max) => {
  const s = String(text ?? '').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/** What a tool call is about, in one short value. Commands and file contents stay out. */
function subject(input = {}) {
  if (typeof input.url === 'string') { try { return new URL(input.url).hostname.replace(/^www\./, ''); } catch { return ''; } }
  if (typeof input.detail?.url === 'string') return subject({ url: input.detail.url });
  if (typeof input.path === 'string') return flat(input.path.split('/').at(-1), 60);
  return '';
}

export function buildLive(host) {
  const now = host.clock.now();
  const agents = new Map(host.registry.list().map((a) => [a.id, a]));
  const approvals = new Set(host.permissions.pendingRequests().map((r) => r.agent_id));
  const checkers = host.rooms.list().filter(isCheckerRoom);
  const envelopes = new Map(host.messages.allEnvelopes().map((m) => [m.id, m]));
  // Who is waiting on whom, from checks that are under way.
  const checking = new Map();
  const waiting = new Map();
  for (const room of checkers) {
    if (room.discussion?.status !== 'active') continue;
    const asked = envelopes.get(room.discussion.peer_message_id)?.sender_id ?? null;
    for (const id of room.member_ids) checking.set(id, asked);
    if (asked) waiting.set(asked, room.member_ids[0]);
  }

  const member = (id) => {
    const run = host.scheduler.activeRun(id);
    const window = host.computer.assignments().find((w) => w.agent_id === id);
    const base = { id, screen: Boolean(window && host.computer.canPeek(id)), tool: null, subject: '', with: null };
    if (approvals.has(id)) return { ...base, state: 'approval' };
    if (run) {
      const last = host.transcripts.tail('agent', id, 30).filter((e) => e.kind === 'tool_call' && e.run_id === run.id).at(-1);
      return {
        ...base, state: run.payload?.kind === 'room_turn' && checking.has(id) ? 'checking' : 'working',
        phase: run.phase ?? null, tool: last?.name ?? null, subject: subject(last?.input), with: checking.get(id) ?? null,
      };
    }
    if (waiting.has(id)) return { ...base, state: 'waiting', with: waiting.get(id) };
    if (!host.deskEnabled(id)) return { ...base, state: 'paused' };
    return { ...base, state: host.scheduler.pendingRuns(id).length ? 'queued' : 'idle' };
  };

  const teams = host.listDesks().filter((desk) => desk.agent_ids.length).map((desk) => {
    const here = new Set(desk.agent_ids);
    const rooms = checkers.filter((room) => room.member_ids.some((id) => here.has(id)));
    const checkerIds = new Set(rooms.flatMap((room) => room.member_ids));
    // The lead first, the checker last: work reads left to right.
    const rank = (id) => (checkerIds.has(id) ? 2 : agents.get(id).profile.lead ? 0 : 1);
    const members = [...desk.agent_ids].sort((a, b) => rank(a) - rank(b)).map((id) => ({ ...member(id), checker: checkerIds.has(id) }));

    const handoffs = [];
    for (const message of envelopes.values()) {
      const at = message.created_at ?? message.sent_at;
      if (now - Date.parse(at) > RECENT_MS) continue;
      const from = host.rooms.has(message.sender_id) ? host.rooms.get(message.sender_id) : null;
      const to = message.target_kind === 'room' && host.rooms.has(message.target_id) ? host.rooms.get(message.target_id) : null;
      const fromId = from ? from.member_ids[0] : message.sender_id;
      const toId = to ? to.member_ids[0] : message.target_id;
      if (!here.has(fromId) || !here.has(toId) || fromId === toId) continue;
      const verdict = from?.verdicts?.find((v) => message.id === `room_reply_${from.id}_${v.epoch}`) ?? null;
      handoffs.push({ id: message.id, from: fromId, to: toId, at, verdict: verdict?.result ?? null, text: flat(verdict ? verdict.note : message.text, 160) });
    }
    handoffs.sort((a, b) => a.at.localeCompare(b.at));

    // The stamp stands until the next piece of work begins.
    const newest = rooms.flatMap((room) => (room.verdicts ?? []).map((v) => ({ ...v, room }))).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    let verdict = null;
    if (newest && newest.room.discussion?.status !== 'active') {
      const asker = newest.for && agents.has(newest.for) ? host.scheduler.activeRun(newest.for) : null;
      const moved = asker && asker.lane !== 'agent' && (asker.started_at ?? '') > newest.at;
      if (!moved) verdict = { id: `${newest.room.id}:${newest.epoch}`, result: newest.result, by: newest.by, note: newest.note, at: newest.at };
    }
    const busy = members.some((m) => ['working', 'checking', 'waiting', 'approval', 'queued'].includes(m.state));
    return { desk: desk.name, enabled: desk.enabled, busy, members, handoffs: handoffs.slice(-MAX_HANDOFFS), verdict };
  });
  return { now: host.clock.iso(), teams };
}
