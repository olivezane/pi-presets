// Optional offline integration test against an installed Pi SDK. No provider requests.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "presets-pi-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.OPENAI_API_KEY = "offline-test-key";
const sdk = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2], "dist/index.js")).href
  : import.meta.resolve("@earendil-works/pi-coding-agent");
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(sdk);
const tui = createRequire(sdk).resolve("@earendil-works/pi-tui");
const { getKeybindings } = await import(pathToFileURL(tui).href);

writeFileSync(join(dir, "presets.json"), JSON.stringify({
  version: 2, active: "default", presets: {
    default: {},
    plan: {
      defaultProvider: "openai", defaultModel: "gpt-5.2", defaultThinkingLevel: "high",
      session: { tools: ["read", "grep"], instructions: "Test prompt" },
    },
  },
}));
writeFileSync(join(dir, "settings.json"), JSON.stringify({
  defaultProvider: "openai", defaultModel: "gpt-5.1", defaultThinkingLevel: "medium",
}));
const settingsManager = SettingsManager.create(dir, dir);
const options = { cwd: dir, agentDir: dir, settingsManager };
const resourceLoader = new DefaultResourceLoader({
  ...options, additionalExtensionPaths: [fileURLToPath(new URL("../extensions/presets.ts", import.meta.url))],
  noSkills: true, noPromptTemplates: true, noThemes: true,
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const sessionManager = SessionManager.inMemory(dir);
const { session } = await createAgentSession({ ...options, resourceLoader, sessionManager });
const errors = [];
let status;
const uiContext = {
  setStatus(_key, value) { status = value; },
  notify(message, type) { if (type !== "info") errors.push(message); },
  select() { assert.fail("expected the TUI selector"); },
  async custom(factory) {
    let result;
    const theme = { fg: (_color, s) => s, bold: (s) => s };
    const picker = factory({ requestRender() {} }, theme, getKeybindings(), (value) => { result = value; });
    assert.match(picker.render(90).join("\n"), /gpt-5.2/);
    picker.handleInput("\x1b[B");
    picker.handleInput("\t");
    assert.match(picker.render(90).join("\n"), /Tools: read, grep/);
    assert.equal(result, undefined);
    picker.handleInput("\x1b");
    picker.handleInput("\r");
    assert.equal(result, "plan");
    return result;
  },
};
try {
  // Shortcut handlers dispatch commands asynchronously. Wait for the actual reload.
  const switched = Promise.withResolvers();
  await session.bindExtensions({
    mode: "tui", uiContext, commandContextActions: {
      reload() {
        const loading = session.reload();
        switched.resolve(loading);
        return loading;
      },
    },
    onError: (error) => errors.push(error),
  });
  assert.ok(session.extensionRunner.getCommand("preset"));
  assert.equal(session.model.id, "gpt-5.1");
  const tools = new Set(session.getActiveToolNames());
  const shortcuts = session.extensionRunner.getShortcuts(getKeybindings().getResolvedBindings());
  const shortcut = shortcuts.get("ctrl+shift+u");
  assert.ok(shortcut);
  await shortcut.handler(session.extensionRunner.createContext());
  const timer = setTimeout(() => switched.reject(new Error("No reload after shortcut: " + errors)), 5000);
  try {
    await switched.promise;
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(errors, []);
  assert.equal(session.model.id, "gpt-5.2");
  assert.equal(status, "preset:plan");
  assert.equal(session.thinkingLevel, "high");
  assert.deepEqual(session.getActiveToolNames(), ["read", "grep"]);
  const prompt = await session.extensionRunner.emitBeforeAgentStart(
    { messageType: "user", prompt: "test" }, { sections: {}, selectedTools: session.getActiveToolNames() });
  assert.equal(prompt.systemPromptOptions.sections.pi_presets, "Test prompt");
  session.setThinkingLevel("low");
  await session.reload();
  assert.equal(session.thinkingLevel, "low");
  assert.ok(session.extensionRunner.getCommand("preset"));
  await session.prompt("/preset use default");
  assert.equal(session.model.id, "gpt-5.1");
  assert.equal(session.thinkingLevel, "medium");
  assert.deepEqual(new Set(session.getActiveToolNames()), tools);
  const entries = sessionManager.getBranch().filter((e) => e.customType === "pi-presets:session");
  assert.deepEqual(entries.map((e) => e.data.name), ["default", "plan", "default"]);
  assert.deepEqual(errors, []);
  console.log("PASS Pi SDK, TUI preview, live settings, prompt, reload and restoration");
} finally {
  session.dispose();
}
