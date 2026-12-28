/**
 * Quick ask inside the app: Ctrl+K (Cmd+K on a Mac), one line, Enter. The desktop has
 * its own box that works over other programs; this is the one a browser can offer.
 */
export function createQuickAsk({ dialog, notice, api, onAsked = () => {}, onOpenWork, onOpenAgent, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const doc = dialog.ownerDocument;
  const LAST = 'better-bots-last-asked';
  const node = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  const last = { read() { try { return localStorage.getItem(LAST); } catch { return null; } }, save(id) { try { localStorage.setItem(LAST, id); } catch { /* it starts on the first bot instead */ } } };
  let draft = '';
  let hiding;

  function say(text, open = null) {
    clearTimeout(hiding);
    const words = node(open ? 'button' : 'span', 'quick-notice-text', text);
    if (open) { words.type = 'button'; words.onclick = () => { notice.hidden = true; open(); }; }
    const close = node('button', 'quick-notice-close', '×'); close.type = 'button'; close.setAttribute('aria-label', 'Dismiss'); close.onclick = () => { notice.hidden = true; };
    notice.replaceChildren(words, close); notice.hidden = false;
    hiding = setTimeout(() => { notice.hidden = true; }, open ? 20_000 : 5000);
  }

  /** Follows one request to its end. A dropped connection is not an end. */
  async function follow(asked) {
    let told = false;
    for (let missed = 0; missed < 600;) {
      await wait(2500);
      let now;
      try { now = await api('GET', `/api/quick?run_id=${encodeURIComponent(asked.run_id)}`); missed = 0; } catch { missed++; continue; }
      if (now.state === 'needs_you' && !told) { told = true; say(`${now.name} needs your OK: ${now.title}`, () => onOpenAgent(now.agent_id)); }
      if (now.state === 'working') told = false;
      if (now.state === 'done') return say(`${now.name} finished: ${now.text}`, () => onOpenWork(now.work_id));
      if (now.state === 'failed') return say(`${now.name} couldn’t finish: ${now.text}`, () => onOpenAgent(now.agent_id));
      if (now.state === 'stopped') return undefined;
    }
    return undefined;
  }

  async function open() {
    if (dialog.open) return;
    const form = node('form', 'quick-form');
    const entry = node('input'); entry.type = 'text'; entry.autocomplete = 'off'; entry.placeholder = 'What do you want done?'; entry.value = draft; entry.setAttribute('aria-label', 'What do you want done?');
    const row = node('div', 'quick-row');
    const who = node('select'); who.setAttribute('aria-label', 'Which bot');
    const hint = node('span', 'quick-hint', 'Enter to send, Esc to close'); hint.setAttribute('role', 'status');
    row.append(who, hint); form.append(entry, row); dialog.replaceChildren(form);
    entry.oninput = () => { draft = entry.value; };
    // Pressing Enter while a word is still being composed picks the word.
    entry.onkeydown = (event) => { if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault(); };
    form.onsubmit = async (event) => {
      event.preventDefault();
      const text = entry.value.trim();
      if (!text || !who.value || entry.disabled) return;
      entry.disabled = true; hint.textContent = 'Sending…';
      try {
        const asked = await api('POST', '/api/quick', { agent_id: who.value, text });
        last.save(asked.agent_id); draft = ''; dialog.close();
        say(`${asked.name} is on it. You’ll be told when it’s done.`);
        onAsked(asked); void follow(asked);
      } catch (error) { entry.disabled = false; entry.focus(); hint.textContent = error.message; }
    };
    dialog.showModal(); entry.focus();
    try {
      const { bots } = await api('GET', '/api/quick');
      for (const bot of bots) { const option = node('option', null, bot.desk ? `${bot.name} · ${bot.desk}` : bot.name); option.value = bot.id; who.append(option); }
      if (bots.some((b) => b.id === last.read())) who.value = last.read();
      if (!bots.length) hint.textContent = 'You have no bots yet. Press New team first.';
    } catch (error) { hint.textContent = error.message; }
  }
  // A click on the shade around the box closes it.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  doc.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (dialog.open) dialog.close();
    else if (!doc.querySelector('dialog[open]')) void open();
  });
  return { open };
}
