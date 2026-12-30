import { routineWhen, whenText } from './today.js';

/** What the checker decided, in words. Only a clear pass says "Checked by". */
export function checkWords(check, name) {
  if (!check) return null;
  if (check.result === 'pass') return { tone: check.edited_after ? 'plain' : 'good', text: check.edited_after ? `Checked by ${name}, then edited` : `Checked by ${name}` };
  if (check.result === 'sent_back') return { tone: 'bad', text: `${name} sent it back` };
  return { tone: 'plain', text: `${name} looked, no clear verdict` };
}

export const fileSize = (bytes) => (bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

export const workFileUrl = (id, path = null, download = false) => `/api/work/file?${new URLSearchParams({ run_id: id, ...(path === null ? {} : { path }), ...(download ? { download: '1' } : {}) })}`;

/** Offered times, on the day someone is looking: weekly means this weekday. */
export function repeatChoices(now = new Date()) {
  return [{ value: `0 9 * * ${now.getDay()}`, label: `Every ${now.toLocaleDateString([], { weekday: 'long' })} at 9:00 AM` },
    { value: '0 9 * * 1-5', label: 'Weekdays at 9:00 AM' }, { value: '0 9 * * *', label: 'Every day at 9:00 AM' }];
}

/** The first lines of a file as a person would read them, without its Markdown. */
export const plainExcerpt = (text) => String(text ?? '').split('\n').map((line) => line.trim())
  .filter((line) => /[\p{L}\p{N}]/u.test(line))
  .map((line) => (line.startsWith('|') ? line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(' · ') : line).replace(/^(?:#+|>|[-*+])\s+|\*\*|`/g, '')).join('\n');

/** A routine on a paused desk will not run, so it must not read as if it will. */
const repeatWords = (repeats) => `${routineWhen(repeats)}${repeats.paused ? ' (desk paused)' : ''}`;

const make = (doc) => (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };

/** The parts a card adds under its words: a preview, the check, and what you can do. */
export function workCard(doc, work, { name, onOpen, onRepeat }) {
  const node = make(doc);
  const box = node('div', 'work-card');
  const main = work.files[0] ?? null;
  if (main) {
    const preview = node('button', `work-preview ${main.kind}`); preview.type = 'button';
    preview.setAttribute('aria-label', `Open ${main.name}`);
    preview.onclick = () => onOpen(main.path);
    if (main.kind === 'image') { const image = node('img'); image.src = workFileUrl(work.id, main.path); image.alt = ''; image.loading = 'lazy'; preview.append(image); }
    const words = node('span', 'work-preview-words');
    words.append(node('strong', null, main.label));
    if (main.excerpt) words.append(node('span', 'work-excerpt', plainExcerpt(main.excerpt)));
    const more = work.files.length - 1;
    words.append(node('small', null, `${fileSize(main.size)}${more ? ` · and ${more} more file${more === 1 ? '' : 's'}` : ''}`));
    preview.append(words); box.append(preview);
  }
  const foot = node('div', 'work-foot');
  const checked = checkWords(work.check, name(work.check?.by));
  if (checked) foot.append(node('span', `work-check ${checked.tone}`, checked.text));
  const actions = node('span', 'work-actions');
  const open = node('button', 'ghost small', 'Open'); open.type = 'button'; open.onclick = () => onOpen(main?.path ?? null);
  const save = node('a', 'ghost small', 'Download'); save.href = workFileUrl(work.id, main?.path ?? null, true); save.download = '';
  actions.append(open, save);
  if (work.repeats) actions.append(node('span', 'work-repeats', repeatWords(work.repeats)));
  else if (work.can_repeat) { const again = node('button', 'ghost small', 'Do this every week'); again.type = 'button'; again.onclick = onRepeat; actions.append(again); }
  for (const item of actions.querySelectorAll('button, a')) item.setAttribute('aria-label', `${item.textContent}: ${work.title}`);
  foot.append(actions); box.append(foot);
  return box;
}

/** The reading view: the answer and each file, in the app, with the same actions. */
export function createWorkViewer({ dialog, api, getAgent, renderText, onOpenAgent, onChanged = () => {} }) {
  const doc = dialog.ownerDocument;
  const node = make(doc);
  const name = (id) => getAgent(id)?.name ?? 'A bot';
  const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
  let work = null;
  let shown = null;
  let repeating = false;
  let status = '';
  let request = 0;

  function reader(file) {
    if (!file) { const text = node('div', 'work-reader md'); text.append(renderText(work.text || 'It finished without a written answer.')); return text; }
    if (file.kind === 'markdown') { const text = node('div', 'work-reader md'); text.append(renderText(file.text)); return text; }
    if (file.kind === 'text') return node('pre', 'work-reader plain', file.text || 'This file is empty.');
    if (file.kind === 'image') { const image = node('img', 'work-reader'); image.src = workFileUrl(work.id, file.path); image.alt = file.name; return image; }
    if (file.kind === 'page' || file.kind === 'pdf') {
      const frame = node('iframe', 'work-reader'); frame.title = file.name;
      // The server also locks the page; a PDF needs its own viewer, so only pages are boxed here.
      if (file.kind === 'page') frame.setAttribute('sandbox', '');
      frame.src = workFileUrl(work.id, file.path); return frame;
    }
    return node('p', 'work-reader note', `${file.name} can’t be shown here. Download it to open it on your computer.`);
  }

  function repeatForm() {
    const form = node('form', 'work-repeat');
    const pick = node('select'); pick.setAttribute('aria-label', 'When to run it');
    for (const { value, label } of repeatChoices()) { const option = node('option', null, label); option.value = value; pick.append(option); }
    const start = node('button', 'primary', 'Start'); const cancel = node('button', 'ghost', 'Cancel'); cancel.type = 'button';
    cancel.onclick = () => { repeating = false; draw(); };
    const line = node('div', 'work-repeat-line'); line.append(pick, start, cancel);
    form.append(line, node('p', 'hint', `${name(work.agent_id)} gets the same request each time: “${work.request.length > 160 ? `${work.request.slice(0, 159).trimEnd()}…` : work.request}”${work.desk_enabled ? '' : ' This desk is paused, so it won’t run until you turn the desk back on.'}`));
    form.onsubmit = async (event) => {
      event.preventDefault(); start.disabled = true;
      try {
        const made = await api('POST', '/api/work/repeat', { run_id: work.id, cron: pick.value, timezone: zone() });
        work.repeats = made.repeats; repeating = false; status = 'Set.'; onChanged();
      } catch (error) { status = error.message; }
      draw();
    };
    return form;
  }

  function draw() {
    const file = work.files.find((f) => f.path === shown) ?? null;
    const head = node('header');
    const titles = node('div');
    const title = node('h1', null, work.title); title.id = 'work-title';
    const by = node('p', 'work-by', `${name(work.agent_id)} · ${whenText(work.at)}`);
    const checked = checkWords(work.check, name(work.check?.by));
    if (checked) by.append(node('span', `work-check ${checked.tone}`, checked.text));
    titles.append(title, by);
    const close = node('button', 'ghost', 'Close'); close.type = 'button'; close.onclick = () => dialog.close();
    head.append(titles, close);
    const parts = [head];
    if (work.check && work.check.result !== 'pass' && work.check.note) parts.push(node('p', 'work-note', `${name(work.check.by)}: ${work.check.note}`));
    if (work.files.length) {
      const tabs = node('nav', 'work-tabs'); tabs.setAttribute('aria-label', 'What to read');
      for (const [path, label] of [[null, 'Answer'], ...work.files.map((f) => [f.path, f.label])]) {
        const tab = node('button', null, label); tab.type = 'button';
        if (path === (file?.path ?? null)) tab.setAttribute('aria-current', 'true');
        tab.onclick = () => { shown = path; draw(); dialog.querySelector('.work-tabs [aria-current]').focus(); };
        tabs.append(tab);
      }
      parts.push(tabs);
    }
    if (file?.changed) parts.push(node('p', 'work-note', 'This file was changed after the work finished. You’re seeing the latest version.'));
    parts.push(reader(file));
    if (file?.cut) parts.push(node('p', 'work-note', 'This is the beginning of a long file. Download it to read the rest.'));
    if (repeating) parts.push(repeatForm());
    const foot = node('footer');
    const save = node('a', 'primary', 'Download'); save.href = workFileUrl(work.id, file?.path ?? null, true); save.download = '';
    foot.append(save);
    if (work.repeats) {
      const undo = node('button', 'ghost', 'Stop repeating'); undo.type = 'button';
      undo.onclick = async () => {
        undo.disabled = true;
        try { await api('DELETE', '/api/automations', { automation_id: work.repeats.id }); work.repeats = null; status = 'It won’t repeat.'; onChanged(); } catch (error) { status = error.message; }
        draw();
      };
      foot.append(node('span', 'work-repeats', repeatWords(work.repeats)), undo);
    } else if (work.can_repeat && !repeating) {
      const again = node('button', 'ghost', 'Do this every week'); again.type = 'button';
      again.onclick = () => { repeating = true; status = ''; draw(); dialog.querySelector('.work-repeat select').focus(); };
      foot.append(again);
    }
    const said = node('span', 'work-status', status); said.setAttribute('role', 'status');
    const chat = node('button', 'ghost', 'Go to chat'); chat.type = 'button';
    chat.onclick = () => { dialog.close(); onOpenAgent(work.agent_id); };
    foot.append(said, chat); parts.push(foot);
    dialog.replaceChildren(...parts);
  }
  dialog.addEventListener('close', () => { request++; dialog.replaceChildren(); });

  return {
    /** `path` picks a file; undefined means the one the answer names, or the answer. */
    async open(id, { path, repeat = false } = {}) {
      const mine = ++request;
      const found = await api('GET', `/api/work?run_id=${encodeURIComponent(id)}`);
      if (mine !== request) return;
      work = found; repeating = repeat && !found.repeats; status = '';
      shown = path === undefined ? found.files.find((f) => f.named)?.path ?? null : path;
      draw();
      if (!dialog.open) dialog.showModal();
      if (repeating) dialog.querySelector('.work-repeat select')?.focus();
    },
  };
}
