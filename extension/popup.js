const connection = document.getElementById("connection");
const instanceName = document.getElementById("instanceName");
const message = document.getElementById("message");
const tabs = document.getElementById("tabs");
const tabCount = document.getElementById("tabCount");

document.getElementById("saveName").addEventListener("click", () => act("setInstanceName", { name: instanceName.value.trim() }, "Name saved."));
document.getElementById("setDefault").addEventListener("click", () => act("setDefault", {}, "This instance is now the default."));
document.getElementById("registerTab").addEventListener("click", () => act("registerActiveTab", {}, "Active tab registered."));

refresh();

async function refresh() {
  try {
    const state = await chrome.runtime.sendMessage({ type: "popup:getState" });
    connection.textContent = state.connected ? "Online" : "Offline";
    connection.classList.toggle("online", state.connected);
    instanceName.value = state.instanceName || "";
    renderTabs(state.tabs || []);
  } catch (error) {
    setMessage(error.message || String(error), "error");
  }
}

async function act(action, params, success) {
  setMessage("");
  const result = await chrome.runtime.sendMessage({ type: "popup:action", action, params }).catch(error => ({ error: error.message }));
  if (result?.error) {
    setMessage(result.error, "error");
    return;
  }
  setMessage(success, "success");
  await refresh();
}

function renderTabs(items) {
  tabCount.textContent = String(items.length);
  tabs.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No controllable tabs";
    tabs.append(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "tab";
    const title = document.createElement("strong");
    title.textContent = item.title || "Untitled";
    const url = document.createElement("span");
    url.textContent = item.url || "about:blank";
    row.append(title, url);
    tabs.append(row);
  }
}

function setMessage(text, state = "") {
  message.textContent = text;
  message.className = state;
}
