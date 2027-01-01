# Agent Bridge debate panel

Ask two or three reviewers a project question, follow their answers and compare the final recommendation with the disagreements. The panel uses [Claude Code Mods](https://code.claude.com/docs/en/plugins/mods/overview) and calls the MCP server named `agent-bridge`. Other MCP clients can use the [same debate tools](../../README.md#debate-a-project-decision).

## Try it in Claude Code

Use Node 24+, Claude Code with Mods support and signed-in CLIs for your selected reviewers. Run these commands from the Agent Bridge checkout.

```sh
npm ci
npm run build
node scripts/debate-preview.mjs /absolute/path/to/project
```

The launcher opens one Claude Code session with this plugin and the checkout's compiled server. It uses `--strict-mcp-config`, so other configured MCP servers are omitted in this session. It saves Bridge history under `~/.agent-bridge-debate-preview` and leaves your normal Bridge database alone. Runtime accounts, native transcripts and usage remain real.

If your regular `agent-bridge` MCP server already has the debate tools, launch `claude --plugin-dir "/path/to/agent-bridge/plugins/agent-bridge-debate"` in your project instead. Check `/mcp` if the server is unavailable.

## Use the panel

1. Enter `/debate Should retries live in the SDK or the queue?`. This opens a preview. The host chat is not included, so add any important constraints to the question.
2. Click a reviewer’s name to include or remove it. Claude and Codex start selected. Antigravity is optional. Each reviewer can read the project, and answers can share project details across the selected providers.
3. Select **Model & effort** next to a reviewer to load its catalogue without sending a prompt. Choose a model, then a reasoning effort if the model offers one. **Save** applies the choices to this debate. Click the saved settings to edit them. **Reset** followed by **Save** restores Bridge defaults. **Cancel** discards edits.
4. Pick one, two or three rounds. Check the run count and the reviewer named for synthesis before pressing **Start**. Two reviewers with two rounds use five runs, including a fresh synthesis using the first selected reviewer’s settings.
5. Select a stage by name to revisit answers. Select the latest stage to resume following progress. Send guidance to a running reviewer when the input is available. For pending permissions, inspect the run with `get_run`. The panel never grants approvals.
6. Copy the recommendation into your chat if useful. Use **Copy run ID** and `get_run` for the full answer when the panel shows a truncated excerpt.

Changing models resets the effort choice. **Refresh** checks the runtime again after a sign-in or catalogue change. Model availability can depend on your account. A model with no reported effort options uses the normal Bridge defaults. The panel uses a five-minute timeout per run even when Codex offers `persistent`. For a different timeout or a separate synthesizer, start the debate through MCP and reopen it in the panel.

**Stop debate** requests cancellation for the entire group. Closing the panel leaves background work running. Enter `/debate` without a question to reopen a recent debate for the current directory. If the start response is lost, use **Retry same request** to recover it without duplicate submissions.

## Validate

From the repository root, run the Claude Code harness separately from the Node suite.

```sh
claude plugin validate --strict plugins/agent-bridge-debate
claude plugin test plugins/agent-bridge-debate
```

Tested using Claude Code 2.1.355 with simulated terminal, desktop and VS Code surfaces and mocked MCP replies. The tests make no model requests.
