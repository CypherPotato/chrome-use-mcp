# Daemon protocol

The daemon listens only on `127.0.0.1:55333`.

## MCP RPC

The MCP process reads `~/.chrome-mcp/daemon.json`, whose `token` authenticates requests to `POST /rpc`. Requests are `{ id, method, params }`; responses are `{ id, result }` or `{ id, error }`.

Methods: `getContext`, `toggleSession`, `importSession`, `runActions`, and `ping`.

## Chrome extension WebSocket

Extensions connect to `ws://127.0.0.1:55333/extension`. The daemon rejects upgrades whose `Origin` is not `chrome-extension://<id>`.

The first message is a `hello` containing protocol version 1, a stable random `instanceId`, a user-editable `instanceName`, browser metadata, and all supported tabs. Daemon requests are `{ type: "request", id, method, params }`; extension responses are `{ type: "response", id, result }` or `{ type: "response", id, error }`. Extension events are `{ type: "event", event, params }`.

Extension methods: `listTabs`, `createTab`, `closeTab`, `importSession`, `runActions`, and `focusTab`.

Each connected extension represents one Chrome profile/instance. The daemon owns global numeric `session_id` values and maps them to `(instanceId, tabId)`. Existing HTTP(S), file, and about:blank tabs are registered as sessions. Restricted URLs such as `chrome://` and `chrome-extension://` are filtered by both the extension and daemon and are removed if a registered tab later navigates to one. A newly created tab becomes a session. `browser_toggle_session(action=start)` uses the selected default instance; if none is selected, it uses the only connected instance or returns an actionable ambiguity error.

The extension stores a stable instance ID in `chrome.storage.local`, uses an offscreen document for its daemon WebSocket, and reconnects after service-worker/offscreen restarts. The popup can rename the instance, select it as default, and register the active tab.
