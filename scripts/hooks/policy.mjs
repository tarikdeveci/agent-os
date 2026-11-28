// Pure decision function for the Agent-tool PreToolUse policy. No I/O here.
const MAX_RUNNING = 2;
const MODEL_EXEMPT = new Set(['Explore', 'web-fetch', 'claude-code-guide', 'statusline-setup']);
const RISK = /git push|--force|rm -rf|reset --hard|\bdelete\b|\bsil\b|\bsilme\b|yayınla|publish/i;

export const OPUS_MARKER = '[opus-onayli]';
export const RISK_MARKER = '[onayli]';

// Returns {decision: 'allow'|'deny'|'ask', reason?}. 'ask' is never produced today
// (deny + marker is used instead) but callers must be able to carry it.
export function decide(toolInput, ctx) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const description = typeof input.description === 'string' ? input.description : '';
  const type = input.subagent_type;
  const registry = ctx?.registry instanceof Map ? ctx.registry : new Map();

  if (type === 'fork') return { decision: 'allow' };

  if ((ctx?.running ?? 0) >= MAX_RUNNING) {
    return { decision: 'deny', reason: 'Aynı anda en fazla 2 Claude alt ajanı çalışabilir. Fazlasını codex exec ile Codex\'e ver ya da birinin bitmesini bekle.' };
  }

  // 'inherit' in the registry is not a fixed model: the subagent would get the session's model.
  const fixed = registry.get(type) === 'inherit' ? undefined : registry.get(type);
  const model = input.model || fixed;
  if (model === 'opus' && !prompt.includes(OPUS_MARKER)) {
    return { decision: 'deny', reason: `Opus sadece kullanıcı açıkça isterse. Kullanıcı istediyse prompt'a ${OPUS_MARKER} ekleyip tekrar çağır.` };
  }

  if (!input.model && !fixed && !MODEL_EXEMPT.has(type)) {
    return { decision: 'deny', reason: 'Bu ajanın sabit modeli yok: model: sonnet (veya basit işte haiku) belirt.' };
  }

  if (RISK.test(`${description}\n${prompt}`) && !prompt.includes(RISK_MARKER)) {
    return { decision: 'deny', reason: `Riskli iş: planı önce kullanıcıya onaylat. Kullanıcı onayladıysa prompt'a ${RISK_MARKER} ekleyip tekrar çağır.` };
  }

  return { decision: 'allow' };
}
