# AgentBridge desktop dashboard

Open the packaged **AgentBridge** app or launch it from a checkout. The desktop app includes the bridge code and uses your signed-in Claude Code, Codex and Antigravity CLIs. Gemini runs through Antigravity. Install only the providers you want to use. Git is required for worktrees.

## Ask your agent to show it

Once your local MCP client has loaded a version of AgentBridge with `open_dashboard`, ask it to show the dashboard. Opening it never starts a model turn or grants an approval. MCP opens it on the computer running the server. On macOS and Windows the default is a compact panel near the menu bar or tray. Click **Expand** for the full controls. Linux uses a window. Pinning a full window keeps it as the default on manual launch.

| Ask your agent | MCP arguments | CLI |
| --- | --- | --- |
| Open AgentBridge | `{}` | `agent-bridge view` |
| Show what's running | `{"view":"active"}` | `agent-bridge view --active` |
| Show what needs my attention | `{"view":"attention"}` | `agent-bridge view --attention` |
| Show this task | `{"runId":"<uuid>"}` | `agent-bridge view --run ID` |
| Show this debate | `{"debateId":"<uuid>"}` | `agent-bridge view --debate ID` |
| Open the full window | `{"view":"window"}` | `agent-bridge view --window` |

Only a top-level host can call this tool. Pass at most one target. Repeated requests use the same desktop instance for the current history. Screen-sharing mode stays enabled if already set. The response confirms a launch request, without reading the screen.

The launcher uses the checkout’s Electron installation, a bundled build in `release/`, or `/Applications/AgentBridge.app` on macOS. To override discovery, set `AGENT_BRIDGE_DESKTOP_PATH` in the local MCP server environment to the absolute path of the executable, e.g. `/Applications/AgentBridge.app/Contents/MacOS/AgentBridge`. Restart the client after changing its configuration.

## First launch

AgentBridge reads the same history as MCP under `~/.agent-bridge` or `AGENT_BRIDGE_HOME`. The task feed opens its SQLite connection read-only. No task starts when you open the app.

If you see **Shared history is read-only**, an older version created your history. You have two choices.

- **Use separate history** opens a window backed by a sibling directory, normally `~/.agent-bridge-desktop`. Reopen it the same way. Tasks and debates there stay separate from MCP. This isolates the AgentBridge database only. The window still uses your normal provider accounts, native chats and project files. Keep the same native chat idle in all other apps while continuing it.
- **Upgrade…** changes the shared database to schema 14. First finish active runs, close older clients, back up the state directory and update every MCP installation using that history. Older clients can no longer open the upgraded database. An upgrade requires confirmation.

## Keep the dashboard small

- Use **Control + Option + B** on macOS or **Ctrl + Alt + B** on Windows and Linux to show or hide the dashboard while it is running. The menu lets you turn the global shortcut off. If another app owns it, use the tray instead.
- Enable notifications in the menu to hear only about input requests, failures or uncertain outcomes. Successful jobs stay quiet. A debate counts as one item even when multiple reviewers are running. Expand its row for per-reviewer activity and requests.
- Activity labels describe the latest recorded action. They cover recent reads, edits, searches and recognizable test commands. The dashboard never runs an additional model to summarize a job.
- Expand the summary above a reply for changed files, test command outcomes and open items when available. The file list comes from the saved Git status snapshot and may include existing changes. Test command counts use recorded exit codes from recent events. Host-reported checks and outstanding work come from `record_handoff`.
- If a host supplied a valid conversation UUID in `origin`, choose **Open in Codex** to request the original desktop thread. Claude Code offers a copyable resume command and Gemini a copyable chat ID. The dashboard does not execute a resume command. Older jobs may have no host ID.

## Everyday use

- **New task** starts in Review. Choose an agent, a project and instructions. Use the model menu in the composer to search or refresh the provider’s catalogue. The adjacent effort menu shows the supported reasoning levels. Leave both unchanged to use the defaults. **Edit in worktree** starts from Git HEAD in a separate checkout. It leaves uncommitted changes behind. Review and integrate the diff yourself.
- **Active** and **Attention** filter recent tasks. Select one for its prompt, activity, result, available token counts and previous turns. **Guide** appears while the worker accepts instructions. Review the project, access and exact request before approving anything. Commands and integrations can affect resources outside the project. **Stop** requests cancellation and leaves completed work intact.
- Replies display Markdown tables, lists, headings and code locally. Links and embedded HTML stay inert.
- **Send** continues a saved conversation. **Fork** starts an independent branch of the conversation where supported. A conversation with custom permissions, extra folders or host access may need its original host. A task with an uncertain outcome needs inspection before retrying.
- **Native chats** searches saved titles or an exact project directory in one provider at a time. Reasoning effort appears when the provider reports it. Review the transcript, then choose **Resume** to add to that chat or **Fork** to leave it unchanged. New links use review access. Already linked conversations retain their mode. Gemini has no native fork.
- **Debates** shows up to 30 recent debates. Choose two or three reviewers and their individual settings. One round collects independent answers, two add critique, three add rebuttal. The selected final reviewer gives a fresh recommendation using its chosen settings. Two reviewers and two rounds use five runs. Reviewers can read the project and their responses are sent to the participating providers. Open a reviewer’s run to answer a request or guide it. **View debate** returns to the rounds. The decision can be copied. For a shortened answer, open its run to read more.

Use **Time limit** to override a task's 30-minute default. Codex persistent effort defaults to 24 hours. Debate limits apply per run and default to five minutes, including the decision. Model discovery can contact the provider without starting inference. Tasks and debates use your normal provider allowances. Review access still permits configured integrations.

Closing the window leaves the tray available. Quitting the app leaves workers running. Use the pin for an always-on-top window where supported. The menu offers notifications and a screen-sharing mode that hides content and disables controls. Screen-sharing mode only affects AgentBridge windows.

## Experimental Tauri preview

This branch also includes a [Tauri prototype](../desktop/tauri/README.md). Electron remains the default. The preview uses the same dashboard and shared history, with separate preferences. Windows validation is incomplete.

## Build and verify

Use Node 24 or newer and npm. From the repository root run

```sh
npm ci --ignore-scripts
npm run build
npm --prefix desktop ci
node dist/cli.js view
```

The optional Electron dependency is confined to `desktop/`. If Finder cannot find a CLI, launch from a configured shell with `AGENT_BRIDGE_CLAUDE_PATH`, `AGENT_BRIDGE_CODEX_PATH` or `AGENT_BRIDGE_AGY_PATH` set to the executable.

```sh
npm run check
npm --prefix desktop test
npm --prefix desktop run smoke
npm --prefix desktop run controls
npm --prefix desktop run polish
npm --prefix desktop run dashboard
npm --prefix desktop run package
```

The smoke checks use temporary histories. The controls check uses synthetic CLI responses and a temporary executable. On Windows, this check requires `rustc` and the MSVC build tools. Set `AGENT_BRIDGE_TEST_ELECTRON` to the absolute path of the packaged executable to run the smoke, polish, controls and dashboard checks against the bundle. Screenshots go to `output/playwright/` or `AGENT_BRIDGE_SCREENSHOT_DIR`.

Packaging builds for the current host and architecture under `release/`. The Apple silicon build is signed ad hoc for local use. Public macOS distribution needs a Developer ID signature and notarization. Test desktop integration on the target platform before distributing a build.

The renderer uses a sandboxed preload with an explicit IPC interface. It renders transcript text locally. The main process uses a separate helper for bridge operations. Provider logos come from [Lobe Icons](https://github.com/lobehub/lobe-icons) version 1.107.0 under the [MIT license](../desktop/assets/LICENSE-lobe-icons).
