// Claude Code hook: spools subagent lifecycle events and tracks running subagents.
// Never writes to stdout, never blocks: every failure is swallowed and exit code is 0.
import { accountName, appendEvent, markStart, markStop, readStdinJson } from './state.mjs';

const HANDLED = new Set(['SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']);

async function main() {
  const input = await readStdinJson();
  if (!input || !HANDLED.has(input.hook_event_name)) return;
  const evt = {
    ts: new Date().toISOString(),
    account: accountName(),
    event: input.hook_event_name,
    session_id: input.session_id ?? null,
    agent_id: input.agent_id ?? null,
    agent_type: input.agent_type ?? null,
    agent_transcript_path: input.agent_transcript_path ?? null,
    cwd: input.cwd ?? null,
    error: input.error ?? null,
    last_assistant_message: typeof input.last_assistant_message === 'string'
      ? input.last_assistant_message.slice(0, 500) : null,
  };
  try { appendEvent(evt); } catch { /* spool failure must not skip state tracking */ }
  if (input.agent_type && input.session_id && input.agent_id) {
    try {
      if (evt.event === 'SubagentStart') markStart(input.session_id, input.agent_id, input.agent_type);
      else if (evt.event === 'SubagentStop') markStop(input.session_id, input.agent_id);
    } catch { /* ignore */ }
  }
}

try { await main(); } catch { /* hooks must never fail */ }
process.exit(0);
