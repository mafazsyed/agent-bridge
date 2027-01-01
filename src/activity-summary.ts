// A small allowlist for the viewer. Never persist file bodies, environment maps, or arbitrary tool input.
export function activitySummary(tool: string, raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const bounded = (value: unknown) => typeof value === 'string'
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 500)
    : undefined;
  if (['Read', 'Write', 'Edit', 'NotebookEdit'].includes(tool)) return bounded(input.file_path ?? input.notebook_path);
  if (['Glob', 'Grep'].includes(tool)) return bounded(input.path) ?? 'Search workspace';
  if (tool === 'Bash') return bounded(input.description) ?? 'Shell command';
  return undefined;
}

// Command names only. Never interpret a shell expression or store its arguments in a new event.
export function commandKind(command: unknown) {
  if (typeof command !== 'string' || /[;&|<>$`\n\r]/.test(command)) return undefined;
  const cmd = command.trim();
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:test|test:[\w-]+)|(?:npx )?(?:jest|vitest|playwright test)|node --test|(?:python3? -m )?pytest|go test|cargo test|dotnet test)(?:\s|$)/.test(cmd)) return 'test';
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:run )?build|cargo build|go build|dotnet build)(?:\s|$)/.test(cmd)) return 'build';
  if (/^(?:cat|head|tail|sed -n|less)\s/.test(cmd)) return 'read';
  if (/^(?:rg|grep|find|ls|git grep)\s/.test(cmd)) return 'search';
  return undefined;
}

type Activity = { type: string; data: Record<string, unknown> };
// Newest first. A label describes the most recent action, never a prediction from a prompt.
export function liveLabel(events: Activity[]) {
  const first = events[0];
  if (!first) return 'Starting';
  const {type, data} = first;
  if (type === 'text') return 'Writing reply';
  if (type === 'result') return 'Finishing';
  if (type === 'started') return 'Starting';
  if (type === 'command_result' || data.status === 'completed') return 'Working';
  if (type !== 'tool' && type !== 'activity') return 'Working';
  if (data.decision === 'deny') return 'Tool blocked';
  const kind = data.kind ?? data.tool;
  if (kind === 'read' || kind === 'Read') {
    const files = new Set<string>();
    for (const e of events) {
      if (e.data.tool !== 'Read' || typeof e.data.summary !== 'string' || e.data.decision === 'deny') break;
      files.add(e.data.summary);
    }
    return files.size > 1 ? 'Reading ' + files.size + ' files' : 'Reading file';
  }
  if (['Grep','Glob','search'].includes(String(kind))) return 'Searching files';
  if (['Edit','Write','NotebookEdit','fileChange','edit'].includes(String(kind))) return 'Editing files';
  if (kind === 'test') return 'Running tests';
  if (kind === 'build') return 'Building';
  if (['Bash','commandExecution','execute'].includes(String(kind))) return 'Running command';
  return 'Using tool';
}
