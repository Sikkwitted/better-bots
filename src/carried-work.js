// A bot that handed work over and was woken by the answer is still on the same job.
// Its chat window holds only what was said, so without this it wakes having forgotten
// every page and file it read, and does the work again. The transcript already keeps
// each call and result; this puts the job's own steps back in front of the model.

const MAX_RUNS = 30; // a full desk passing work one bot at a time; the size limit below still applies
const CLIPPED_RESULT_CHARS = 700;
const MISSING = { ok: false, error: 'not_recorded', message: 'This result was not recorded.' };

const isStep = (e) => ['reasoning', 'agent_text', 'tool_call', 'tool_result'].includes(e.kind);

/**
 * The runs this wake continues, oldest first: the latest run that sent something to
 * whoever is answering, then whatever that run was itself continuing. `mayCarry`
 * refuses a run the person cancelled and mail that was withdrawn.
 *
 * A lead often asks several bots at once, and each answer wakes it separately. Those
 * other answers belong to the same job, so they come along too: without them it
 * waits for a bot that has already replied. `current` is the mail waking it now.
 */
export function carriedRuns(entries, { senders, before = entries.length, mayCarry = () => true, current = new Set() }) {
  const runs = [];
  let wanted = new Set(senders);
  let end = before;
  while (wanted.size && runs.length < MAX_RUNS) {
    let found = null;
    for (let i = end - 1; i >= 0 && !found; i--) {
      const e = entries[i];
      if (e.kind === 'tool_call' && e.name === 'SendToAgent' && e.run_id && wanted.has(e.input?.target_id)) found = e.run_id;
    }
    if (!found || runs.some((r) => r.id === found)) break;
    const start = entries.findIndex((e) => e.run_id === found);
    const mail = entries.filter((e) => e.kind === 'peer_message_in' && e.run_id === found);
    if (!mayCarry(found, mail)) break;
    // What the person typed is recorded just before the run it started.
    let ask = null;
    if (!mail.length) for (let i = start - 1; i >= 0 && !ask; i--) if (entries[i].kind === 'user_message') ask = entries[i];
    runs.unshift({ id: found, start, mail, ask });
    wanted = new Set(mail.map((m) => m.sender_id));
    end = start;
  }
  if (!runs.length) return runs;
  const known = new Set(runs.map((r) => r.id));
  const refused = new Set();
  const asked = new Set();
  for (let i = runs[0].start; i < before; i++) {
    const e = entries[i];
    if (e.kind === 'tool_call' && e.name === 'SendToAgent' && known.has(e.run_id)) asked.add(e.input?.target_id);
    if (e.kind !== 'peer_message_in' || !e.run_id || known.has(e.run_id) || refused.has(e.run_id) || current.has(e.message_id) || !asked.has(e.sender_id)) continue;
    const mail = entries.filter((m) => m.kind === 'peer_message_in' && m.run_id === e.run_id);
    if (!mayCarry(e.run_id, mail)) { refused.add(e.run_id); continue; }
    known.add(e.run_id);
    runs.push({ id: e.run_id, start: entries.findIndex((m) => m.run_id === e.run_id), mail, ask: null });
  }
  return runs.sort((a, b) => a.start - b.start).slice(-MAX_RUNS);
}

/** One run's steps as the provider-neutral messages the host sent at the time. */
function steps(entries, runId, withReasoning) {
  const out = [];
  let step = null;
  let open = null;
  const close = () => {
    if (!step) return;
    if (step.calls.length) {
      out.push({ role: 'assistant', content: step.text.join('\n'), tool_calls: step.calls, ...(withReasoning && step.reasoning ? { reasoning: step.reasoning } : {}) });
      out.push({ role: 'tool_results', results: step.calls.map((c) => ({ call_id: c.id, name: c.name, output: step.results.get(c) ?? MISSING })) });
    } else if (step.text.length) {
      out.push({ role: 'assistant', content: step.text.join('\n'), ...(withReasoning && step.reasoning ? { reasoning: step.reasoning } : {}) });
    }
    step = null; open = null;
  };
  let inside = false;
  for (const e of entries) {
    if (!isStep(e)) continue;
    // Results carry no run id. They always follow their call, one at a time.
    if (e.kind === 'tool_result') { if (inside && open && open.name === e.name) { step.results.set(open, e.result ?? MISSING); open = null; } continue; }
    inside = e.run_id === runId;
    if (!inside) continue;
    // Thinking or talking again after a call means the model was given its results.
    if (step?.calls.length && e.kind !== 'tool_call') close();
    step ??= { text: [], reasoning: '', calls: [], results: new Map() };
    if (e.kind === 'reasoning') step.reasoning += e.text;
    else if (e.kind === 'agent_text') step.text.push(e.text);
    else { open = { id: e.call_id ?? `call_${out.length}_${step.calls.length}`, name: e.name, input: e.input ?? {} }; step.calls.push(open); }
  }
  close();
  return out;
}

const size = (messages) => messages.reduce((n, m) => n + JSON.stringify(m).length, 0);

/** Oldest results give way first. Calls, words and the newest findings stay whole. */
function fit(messages, maxChars) {
  let over = size(messages) - maxChars;
  const out = messages.map((m) => {
    if (over <= 0 || m.role !== 'tool_results') return m;
    const results = m.results.map((r) => {
      const text = JSON.stringify(r.output);
      if (over <= 0 || text.length <= CLIPPED_RESULT_CHARS + 100) return r;
      over -= text.length - CLIPPED_RESULT_CHARS;
      return { ...r, output: { ok: r.output?.ok !== false, shortened: true, note: 'Shortened to save space. Open it again only if you need the rest.', start: text.slice(0, CLIPPED_RESULT_CHARS) } };
    });
    return { ...m, results };
  });
  return over > 0 ? null : out;
}

/**
 * The job so far, ready to place before the wake. Null when there is nothing to carry
 * or it cannot fit; the turn then runs as it would have without it.
 */
export function carryWork(entries, { senders, current, mayCarry, maxChars, withReasoning = false, renderMail }) {
  let runs = carriedRuns(entries, { senders, mayCarry, current });
  while (runs.length) {
    const messages = runs.flatMap((run) => [
      ...(run.mail.length ? [{ role: 'user', content: renderMail(run.mail) }] : run.ask ? [{ role: 'user', content: run.ask.text ?? '', attachments: run.ask.attachments }] : []),
      ...steps(entries, run.id, withReasoning),
    ]);
    const fitted = fit(messages, maxChars);
    // Everything from the first carried run on is now told in full, in order.
    if (fitted) return { messages: fitted, run_ids: runs.map((r) => r.id), from: runs[0].ask ? entries.indexOf(runs[0].ask) : runs[0].start };
    runs = runs.slice(1);
  }
  return null;
}
