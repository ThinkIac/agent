import assert from "node:assert/strict";
import { closeChatTab } from "../../shell/views/lib/chat_tabs.js";
import { saveSessionState, restoreSessionState } from "../../shell/views/persistence.js";

const values = new Map();
globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
};

// A persistência precisa receber o workspace já mutado: um refresh logo após
// fechar uma aba não pode restaurá-la.
const previous = {
    tabs: [{ sessionId: "orbit-a" }, { sessionId: "orbit-b" }],
    appTabs: [],
    activeTab: "orbit-b",
    sessionId: "orbit-b",
    sessionCache: { "orbit-b": [{ role: "user", content: "oi" }] },
    unreadMap: {},
    isMobile: false,
    history: [{ role: "user", content: "oi" }],
    activeIsApp: false,
};
const closed = closeChatTab("orbit-b", previous);
saveSessionState({ ...previous, ...closed, sessionCache: {} });
assert.deepEqual(restoreSessionState().tabs, [{ sessionId: "orbit-a" }]);
assert.equal(restoreSessionState().activeTab, "orbit-a");
