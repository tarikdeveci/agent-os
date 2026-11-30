// Claude Code PreToolUse hook for the Agent tool. Fails open: any error means allow, exit 0.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { accountName, appendEvent, readStdinJson, runningCount } from './state.mjs';
import { decide } from './policy.mjs';

const REGISTRY = fileURLToPath(new URL('../../dist/registry.json', import.meta.url));

function loadRegistry() {
  try {
    const list = JSON.parse(fs.readFileSync(REGISTRY, 'utf8').replace(/^\uFEFF/, ''));
    return new Map(list.filter((a) => a && a.name && a.model).map((a) => [a.name, a.model]));
  } catch { return null; }
}

function log(evt) {
  try { appendEvent({ ts: new Date().toISOString(), account: accountName(), event: 'PolicyDecision', ...evt }); } catch { /* ignore */ }
}

async function main() {
  const input = await readStdinJson();
  if (!input || (input.tool_name !== 'Agent' && input.tool_name !== 'Task')) return;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const sessionId = input.session_id ?? null;
  const running = sessionId ? runningCount(sessionId) : 0;
  const registry = loadRegistry();
  // Without the registry every known agent would look model-less: fail open instead.
  const result = registry
    ? decide(toolInput, { running, registry })
    : { decision: 'allow', reason: 'registry okunamadi, fail-open' };
  log({
    session_id: sessionId,
    subagent_type: toolInput.subagent_type ?? null,
    model: toolInput.model ?? null,
    running,
    decision: result.decision,
    reason: result.reason ?? null,
  });
  if (result.decision === 'allow') return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision,
      permissionDecisionReason: result.reason,
    },
  }));
}

try { await main(); } catch (e) { log({ decision: 'allow', error: String(e && e.message || e) }); }
process.exitCode = 0;
