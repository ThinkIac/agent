import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { closeAllAppTabs } from "../views/lib/app_tabs.js";

const base = {
    appTabs: [{ id: "tasks" }, { id: "agenda" }],
    activeTab: "tasks",
    activeIsApp: true,
    sessionId: "orbit-a",
};

// Fechar todos os apps remove o Dock e volta para a conversa atual.
assert.deepEqual(closeAllAppTabs(base), {
    ...base,
    appTabs: [],
    activeTab: "orbit-a",
    activeIsApp: false,
});

// Sem conversa aberta, fechar o app ativo deixa o workspace vazio.
assert.deepEqual(closeAllAppTabs({ ...base, sessionId: "" }), {
    ...base,
    sessionId: "",
    appTabs: [],
    activeTab: "",
    activeIsApp: false,
});

// Se o usuário está num chat, o chat ativo permanece selecionado.
assert.deepEqual(closeAllAppTabs({ ...base, activeTab: "orbit-a", activeIsApp: false }), {
    ...base,
    appTabs: [],
    activeTab: "orbit-a",
    activeIsApp: false,
});

const [windows, menuList, sidebar, home] = await Promise.all([
    readFile(new URL("../views/Windows.svelte", import.meta.url), "utf8"),
    readFile(new URL("../views/MenuList.svelte", import.meta.url), "utf8"),
    readFile(new URL("../views/Sidebar.svelte", import.meta.url), "utf8"),
    readFile(new URL("../views/Home.svelte", import.meta.url), "utf8"),
]);

assert.match(windows, /aria-label="Fechar todos os apps do Dock"/);
assert.match(windows, /dispatch\('closeAllApps'\)/);
assert.match(menuList, /on:closeAllApps=\{onCloseAllApps\}/);
assert.match(sidebar, /dispatch\("closeAllApps"\)/);
assert.match(home, /on:closeAllApps=\{handleCloseAllApps\}/);

console.log("app tabs: ok");
