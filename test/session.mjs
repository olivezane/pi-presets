import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPresets } from "../src/commands.mjs";
import { createStore } from "../src/files.mjs";

async function setup({ flag, argv = [], trusted = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-presets-session-"));
  const store = createStore(dir);
  const write = (file, value) => writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  const cfg = {
    version: 2, active: "default", base: { session: { instructions: "base" } },
    presets: {
      default: {},
      coding: { defaultModel: "next", defaultProvider: "provider", defaultThinkingLevel: "high",
        session: { instructions: "parent", instructionsFile: "parent.md", tools: ["read", "edit"] } },
      plan: { extends: "coding", session: { instructions: "child", instructionsFile: "plan.md", tools: ["read", "late"] } },
      empty: { session: { tools: [] } },
      unavailable: { defaultProvider: "unknown", defaultModel: "offline" },
      missing: { session: { instructionsFile: "absent.md" } },
      list: {},
    },
  };
  write("presets.json", cfg);
  write("parent.md", "file1");
  write("plan.md", "file2");
  mkdirSync(join(dir, ".pi"));
  write(".pi/presets.json", { version: 2, presets: {
    plan: { defaultThinkingLevel: "low", session: { tools: ["read"], instructionsFile: "plan.md" } },
    escape: { session: { instructionsFile: "../parent.md" } },
  } });
  write(".pi/plan.md", "project prompt");
  const events = {};
  const log = [], branch = [], sent = [];
  const state = { level: "medium", tools: ["read", "write"], available: ["read", "write", "edit"],
    reloads: 0, model: { provider: "original", id: "model" } };
  const pi = {
    registerFlag(name) { assert.equal(name, "preset"); },
    getFlag: () => flag,
    registerCommand(name, cmd) { assert.equal(name, "preset"); state.cmd = cmd; },
    registerShortcut(key, shortcut) { assert.equal(key, "ctrl+shift+u"); state.shortcut = shortcut; },
    sendUserMessage(...args) { sent.push(args); },
    on(event, handler) { events[event] = handler; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data: structuredClone(data) }); },
    getAllTools: () => state.available.map((name) => ({ name })),
    getActiveTools: () => [...state.tools],
    setActiveTools(names) { state.tools = names.filter((name) => state.available.includes(name)); },
    getThinkingLevel: () => state.level,
    setThinkingLevel(level) { state.level = level; },
    async setModel(model) { state.model = model; state.level = "off"; return true; },
  };
  const ctx = {
    cwd: dir, hasUI: true, isIdle: () => true, isProjectTrusted: () => trusted,
    get model() { return state.model; },
    modelRegistry: { find: (provider, id) => provider === "unknown" ? undefined : { provider, id } },
    sessionManager: { getSessionId: () => "session", getBranch: () => branch },
    ui: { setStatus(_key, text) { state.status = text; }, notify(message, type) { log.push({ message, type }); } },
    async reload() {
      await events.session_shutdown({ reason: "reload" }, ctx);
      state.reloads++;
      await start("reload");
    },
  };
  async function start(reason) {
    registerPresets(pi, { dir, self: () => undefined, argv: ["node", "pi", ...argv] });
    await events.session_start({ reason }, ctx);
  }
  const turn = () => {
    const options = { sections: { other: "keep" } };
    events.before_agent_start({ systemPromptOptions: options }, ctx);
    assert.equal(options.sections.other, "keep");
    return options.sections.pi_presets;
  };
  await start("startup");
  return { ctx, cfg, store, write, log, state, turn, sent, branch, events, start, run: (args) => state.cmd.handler(args, ctx) };
}

{
  const { run, ctx, store, log, state, turn, branch, sent, events } = await setup();
  assert.equal(state.status, "preset:default");
  await state.shortcut.handler(ctx);
  assert.deepEqual(sent, [["/preset use", { expandPromptTemplates: true }]]);
  await run("list");
  assert.equal(state.reloads, 0, "a subcommand wins a name collision");
  await run("plan");
  assert.deepEqual(state.model, { provider: "provider", id: "next" });
  assert.equal(state.level, "high");
  assert.deepEqual(state.tools, ["read"]);
  assert.match(log.at(-1).message, /late/);
  assert.equal(store.load().settings.session, undefined);
  assert.equal(store.load().state.managed.includes("session"), false);
  const before = branch.length;
  state.available.push("late");
  state.tools.push("write");
  const expected = "base\n\nparent\n\nchild\n\nfile1\n\nfile2";
  assert.equal(turn(), expected);
  assert.deepEqual(state.tools, ["read", "late"]);
  assert.equal(events.before_agent_start({ systemPrompt: "prior" }, ctx).systemPrompt, "prior\n\n" + expected);
  state.level = "low";
  await ctx.reload();
  assert.equal(state.level, "low");
  assert.equal(branch.length, before, "turns and reloads do not append duplicate entries");
  assert.equal(JSON.stringify(branch).includes("child"), false);
  await run("clone plan copy");
  await run("sync");
  await run("use copy");
  assert.equal(turn(), expected);
  assert.equal(store.load().cfg.presets.copy.extends, undefined);
  await run("rename copy renamed");
  assert.equal(state.status, "preset:renamed");
  await run("use empty");
  assert.deepEqual(state.model, { provider: "original", id: "model" });
  assert.equal(state.level, "medium");
  assert.deepEqual(state.tools, []);
  await run("use default");
  assert.deepEqual(state.tools, ["read", "write"]);
  assert.equal(turn(), "base");
  const snapshot = store.snapshot();
  await run("use missing");
  assert.match(log.at(-1).message, /absent.md/);
  assert.deepEqual(store.snapshot(), snapshot);
  await run("use unavailable");
  assert.equal(log.at(-1).type, "warning");
  assert.match(log.at(-1).message, /unknown\/offline/);
  assert.equal(state.model.id, "model");
  console.log("PASS runtime switching, prompt inheritance, tool restoration, alias and rollback preflight");
}

{
  const { ctx, state, store, run, log, turn, events, branch, start } = await setup();
  const snapshot = store.snapshot();
  assert.equal(state.cmd.getArgumentCompletions("use project:p")[0].label, "project:plan");
  await run("use project:plan");
  assert.equal(state.level, "low");
  assert.deepEqual(state.tools, ["read"]);
  assert.equal(turn(), "project prompt");
  assert.match(state.status, /project:plan · 会话/);
  await start("resume");
  assert.equal(turn(), "project prompt");
  await run("project:escape");
  assert.match(log.at(-1).message, /must stay inside/);
  assert.equal(turn(), "project prompt");
  assert.equal(state.reloads, 0);
  assert.deepEqual(store.snapshot(), snapshot);
  branch.pop();
  await events.session_tree({}, ctx);
  assert.equal(turn(), "base");
  const untrusted = await setup({ trusted: false });
  await untrusted.run("use project:plan");
  assert.match(untrusted.log.at(-1).message, /trust/);
  assert.equal(untrusted.turn(), "base");
  console.log("PASS trusted project isolation, session history and branch navigation");
}

{
  const { state, ctx, store, run, turn } = await setup({ flag: "coding", argv: ["--thinking", "medium"] });
  assert.equal(state.model.id, "next");
  assert.equal(state.level, "medium");
  assert.match(turn(), /parent/);
  assert.equal(store.load().cfg.active, "default");
  assert.equal(store.listBackups().length, 0);
  await ctx.reload();
  assert.match(state.status, /coding · 会话/);
  await run("use default");
  assert.equal(state.status, "preset:default");
  await ctx.reload();
  assert.equal(state.status, "preset:default");
  const explicit = await setup({ flag: "coding", argv: ["--model", "original/model:medium", "-t", "read,write"] });
  assert.equal(explicit.state.model.id, "model");
  assert.equal(explicit.state.level, "medium");
  assert.deepEqual(explicit.state.tools, ["read", "write"]);
  console.log("PASS CLI priority, one-shot startup and session-only selection");
}

{
  const { store, write, cfg, run, log, turn, state } = await setup();
  write("presets-state.json", { version: 1, revision: "changed" });
  turn();
  assert.match(state.status, /配置已变更/);
  for (const session of [null, { tools: "read" }, { tools: [null] }, { instructions: 3 }, { instructionsFile: {} }, { typo: true }]) {
    cfg.presets.plan.session = session;
    write("presets.json", cfg);
    const before = store.snapshot();
    await run("use plan");
    assert.match(log.at(-1).message, /Invalid session/);
    assert.deepEqual(store.snapshot(), before);
  }
  console.log("PASS stale status and validation before writes");
}
