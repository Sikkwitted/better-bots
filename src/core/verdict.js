// A checker answers in words; the app needs to know which way it went. Only a clear
// opening counts. Anything else is "unclear", so doubt is never shown as a pass.

const PASS = /^pass(?:ed|es)?\b/i;
const BACK = /^(?:sent|send) back\b/i;
const ANY_PASS = /\bPASS(?:ED)?\b/;
const ANY_BACK = /\bSENT BACK\b/i;

export function readVerdict(text) {
  const lines = String(text ?? '').split('\n').map((line) => line.replace(/[*_`#>]/g, '').trim()).filter(Boolean);
  const first = (lines[0] ?? '').replace(/^(?:final )?(?:verdict|result)\s*[:\-–—]\s*/i, '');
  const back = BACK.test(first);
  const pass = PASS.test(first);
  const mixed = pass ? ANY_BACK.test(first) || /^pass(?:ed|es)?\s*(?:\/|or\b|\?)/i.test(first) : back && ANY_PASS.test(first);
  if (mixed || (!pass && !back)) return { result: 'unclear', note: lines.join(' ').slice(0, 240) };
  const rest = [first.replace(pass ? PASS : BACK, '').replace(/^[\s.:,;!\-–—]+/, ''), ...lines.slice(1)].filter(Boolean).join(' ');
  return { result: pass ? 'pass' : 'sent_back', note: rest.slice(0, 240) };
}

/** Several checkers: one refusal sends it back, and a pass needs all of them. */
export function combineVerdicts(verdicts) {
  if (!verdicts.length) return null;
  return verdicts.find((v) => v.result === 'sent_back') ?? verdicts.find((v) => v.result === 'unclear') ?? verdicts[0];
}
