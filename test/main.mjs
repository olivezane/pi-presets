/** Run with node test/main.mjs. Only Pi's UI, lifecycle and package updater are simulated. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual as same } from "node:util";
import { join } from "node:path";
import { registerPresets } from "../src/commands.mjs";
import { createStore } from "../src/files.mjs";

let failed = 0;
const ok = (label, cond) => {
	console.log((cond ? "PASS " : "FAIL ") + label);
	if (!cond) failed++;
};
const srcs = (list) => list.map((entry) => (typeof entry === "string" ? entry : entry.source));

async function setup({ settings, presets, mcp, files = {}, reloadThrows = false, idle = true, hasUI = false, confirm,
	dir = mkdtempSync(join(tmpdir(), "presets-test-")), session = "A", self }) {
	const write = (name, value) =>
		writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
	if (settings !== undefined) write("settings.json", settings);
	if (presets !== undefined) write("presets.json", presets);
	if (mcp !== undefined) write("mcp.json", mcp);
	for (const [name, value] of Object.entries(files)) write(name, value);

	let cmd, shutdown;
	const updates = [];
	const hooks = {};
	registerPresets({
		registerCommand: (_name, options) => { cmd = options; },
		registerFlag() {},
		registerShortcut() {},
		getThinkingLevel: () => "medium",
		getActiveTools: () => ["read", "write"],
		on: (event, handler) => { if (event === "session_shutdown") shutdown = handler; },
	}, {
		dir, self: () => self,
		update: async (options) => {
			updates.push(options);
			await hooks.update?.();
		},
	});

	const notify = [];
	const asked = [];
	const ui = { notify: (message, type = "info") => notify.push(`${type}: ${message}`) };
	if (confirm !== undefined) {
		ui.confirm = async (title) => {
			asked.push(title);
			return typeof confirm === "function" ? confirm(title) : confirm;
		};
	}
	let reloads = 0;
	const ctx = {
		ui,
		hasUI,
		sessionManager: { getSessionId: () => session },
		isIdle: () => idle,
		reload: async () => {
			reloads++;
			await hooks.reload?.();
			if (reloadThrows) throw new Error("package load failed");
		},
	};

	return {
		cmd, shutdown, ctx, notify, asked, updates, hooks, dir,
		run: (args) => cmd.handler(args, ctx),
		backups: () => createStore(dir).listBackups(),
		reloads: () => reloads,
		last: () => notify.at(-1) ?? "",
		read: (name) => JSON.parse(readFileSync(join(dir, name), "utf8")),
		text: (name) => readFileSync(join(dir, name), "utf8"),
		has: (name) => existsSync(join(dir, name)),
		mkdir: (name) => mkdirSync(join(dir, name)),
		write,
	};
}

// --- presets.json format boundary ------------------------------------------
{
	const t = await setup({ settings: { packages: ["npm:a"] } });
	await t.run("create web");
	ok("a fresh file declares version 2", t.read("presets.json").version === 2);
	await t.run("use web");
	ok("switching keeps the format version", t.read("presets.json").version === 2);
}

for (const version of [undefined, 1, "2", 3]) {
	const presets = { version, active: "default", presets: { default: { packages: ["npm:old"] } } };
	const t = await setup({ settings: { packages: ["npm:live"] }, presets, mcp: { mcpServers: {} } });
	const before = createStore(t.dir).snapshot();
	await t.run("apply");
	ok("unsupported format rejected: " + String(version), t.last().startsWith("error:") && t.last().includes("presets.json") &&
		t.last().includes("version"));
	await t.run("sync");
	await t.shutdown({ reason: "quit" }, t.ctx);
	ok("unsupported format never rewritten: " + String(version), same(createStore(t.dir).snapshot(), before) &&
		t.reloads() === 0 && !t.has("presets-backups"));
}

{
	const t = await setup({ settings: {}, presets: { version: 2, active: "web", presets: { web: { mcp: { mcpServers: {} } } } } });
	await t.run("apply");
	ok("mcp alone no longer implies custom mode", t.last().startsWith("error:") && t.last().includes("mcpMode") &&
		!t.has("mcp.json") && t.reloads() === 0);
}

{
	const t = await setup({ settings: {}, hasUI: true, confirm: true });
	await t.run("create web");
	const [id] = t.backups();
	const file = "presets-backups/" + id + ".json";
	const backup = t.read(file);
	backup.raw.cfg = JSON.stringify({ active: "old", presets: { old: {} } });
	t.write(file, backup);
	const before = createStore(t.dir).snapshot();
	await t.run("restore " + id);
	ok("restore cannot reintroduce an unversioned preset file", t.last().startsWith("error:") && t.last().includes("version") &&
		t.asked.length === 0 && same(createStore(t.dir).snapshot(), before));
}

// --- switch, snapshot, quit -------------------------------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a"], defaultModel: "x" },
		presets: {
			version: 2,
			active: "default",
			presets: {
				default: { packages: ["npm:a"] },
				web: { packages: ["npm:b", "npm:c"], mcpMode: "custom", mcp: { mcpServers: { srv: { command: "x" } } } },
			},
		},
		mcp: { mcpServers: { old: { command: "y" } } },
	});

	await t.cmd.handler("use web", t.ctx);
	ok("switch applies the preset", t.read("presets.json").active === "web" && same(srcs(t.read("settings.json").packages), ["npm:b", "npm:c"]));
	ok("switch writes the preset's mcp.json", same(Object.keys(t.read("mcp.json").mcpServers), ["srv"]));
	ok("backup keeps the previous settings", createStore(t.dir).readBackup(t.backups()[0]).settings.packages[0] === "npm:a");
	ok("shared MCP saved separately", !t.read("presets.json").presets.default.mcp && t.read("presets-state.json").sharedMcp.mcpServers.old.command === "y");

	await t.shutdown({ reason: "reload" }, t.ctx);
	ok("reload does not reset to default", t.read("presets.json").active === "web");

	await t.shutdown({ reason: "quit" }, t.ctx);
	const cfg = t.read("presets.json");
	ok("quit restores the default preset", cfg.active === "default" && same(srcs(t.read("settings.json").packages), ["npm:a"]));
	ok("quit restores the default mcp", same(Object.keys(t.read("mcp.json").mcpServers), ["old"]));
	ok("switched preset kept its own mcp", same(cfg.presets.web.mcp, { mcpServers: { srv: { command: "x" } } }));
	ok("settings keep unrelated keys", t.read("settings.json").defaultModel === "x");
}

// --- grammar: help, add/remove, delete confirmation, default ----------------
{
	const t = await setup({
		settings: { packages: ["npm:a"], defaultModel: "x" },
		presets: { version: 2, active: "default", presets: { default: { packages: ["npm:a"] }, web: { packages: ["npm:b"] } } },
	});
	const snapshot = () => JSON.stringify(t.read("settings.json"));

	await t.cmd.handler("default", t.ctx);
	ok("bare /preset default only reports", t.read("presets.json").default === undefined);

	await t.cmd.handler("default web", t.ctx);
	ok("default set to web", t.read("presets.json").default === "web");

	await t.cmd.handler("default nope", t.ctx);
	ok("unknown default rejected", t.read("presets.json").default === "web");

	await t.cmd.handler("use web", t.ctx);
	ok("active is web", t.read("presets.json").active === "web");

	await t.cmd.handler("web", t.ctx);
	ok("bare /preset <name> switches directly", t.reloads() === 2 && t.read("presets.json").active === "web");

	await t.cmd.handler("use default", t.ctx);
	const settingsBefore = snapshot();
	await t.cmd.handler("", t.ctx);
	ok("bare /preset prints help", t.last().includes("/preset use [name]") && t.last().includes("Presets:"));
	ok("help changed nothing", snapshot() === settingsBefore && t.read("presets.json").active === "default");

	const webBefore = srcs(t.read("presets.json").presets.web.packages);
	await t.cmd.handler("add web npm:new", t.ctx);
	ok("name+source edits that preset", same(srcs(t.read("presets.json").presets.web.packages), [...webBefore, "npm:new"]));
	ok("non-active edit leaves settings alone", snapshot() === settingsBefore);

	const activeBefore = srcs(t.read("settings.json").packages);
	await t.cmd.handler("add npm:solo", t.ctx);
	ok("source only edits active preset", same(srcs(t.read("settings.json").packages), [...activeBefore, "npm:solo"]));

	await t.cmd.handler("remove npm:solo", t.ctx);
	ok("plain remove hits active", same(srcs(t.read("settings.json").packages), activeBefore));

	await t.cmd.handler("remove web npm:new", t.ctx);
	ok("named remove", !srcs(t.read("presets.json").presets.web.packages).includes("npm:new"));

	await t.cmd.handler("add webb", t.ctx);
	ok("lone unknown word rejected", t.last().startsWith("error: Not a preset or a package"));

	await t.cmd.handler("add fresh npm:f1 npm:f2", t.ctx);
	ok("add creates unknown preset", same(srcs(t.read("presets.json").presets.fresh.packages), ["npm:f1", "npm:f2"]));

	await t.cmd.handler("remove fresh", t.ctx);
	ok("ambiguous remove cannot delete", t.last().includes("/preset delete") && t.read("presets.json").presets.fresh);
	await t.run("delete fresh");
	ok("delete refuses without UI", t.read("presets.json").presets.fresh !== undefined && t.last().includes("interactive UI"));

	const confirmCtx = (answer) => {
		const messages = [];
		return {
			messages,
			ctx: {
				...t.ctx,
				hasUI: true,
				ui: {
					notify: (message, type = "info") => messages.push(`${type}: ${message}`),
					confirm: async (title) => {
						t.asked.push(title);
						return answer;
					},
				},
			},
		};
	};

	let q = confirmCtx(false);
	await t.cmd.handler("delete fresh", q.ctx);
	ok("cancelled delete keeps the preset", t.read("presets.json").presets.fresh !== undefined && t.asked[0].includes("fresh"));

	q = confirmCtx(true);
	await t.cmd.handler("delete fresh", q.ctx);
	ok("confirmed delete removes the preset", t.read("presets.json").presets.fresh === undefined);

	q = confirmCtx(true);
	await t.cmd.handler("delete default", q.ctx);
	ok("active preset not deletable", t.read("presets.json").presets.default !== undefined && q.messages[0].includes("Cannot delete the active preset"));
}

// --- shared packages -------------------------------------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a", "npm:s"] },
		presets: {
			version: 2,
			active: "default",
			shared: ["npm:s"],
			presets: { default: { packages: ["npm:a"] }, web: { packages: ["npm:b"] }, dup: { packages: ["npm:s", "npm:b"] } },
		},
	});

	await t.cmd.handler("use web", t.ctx);
	ok("shared prepended on switch", same(srcs(t.read("settings.json").packages), ["npm:s", "npm:b"]));
	ok("preset keeps only its own", same(srcs(t.read("presets.json").presets.web.packages), ["npm:b"]));

	// An external install requires explicit sync.
	t.write("settings.json", { packages: ["npm:s", "npm:b", "npm:x"] });
	await t.cmd.handler("shared", t.ctx);
	ok("shared list shown", t.last().includes("npm:s"));

	await t.run("shared add npm:z");
	ok("external packages protected from implicit changes", t.last().includes("/preset sync"));
	await t.run("sync");
	await t.run("shared add npm:z");
	ok("shared add lands in settings", same(srcs(t.read("settings.json").packages), ["npm:s", "npm:z", "npm:b", "npm:x"]));
	ok("shared add persisted", srcs(t.read("presets.json").shared).includes("npm:z"));
	ok("preset not polluted by shared", same(srcs(t.read("presets.json").presets.web.packages), ["npm:b", "npm:x"]));

	await t.cmd.handler("add npm:s", t.ctx);
	ok("add refuses shared source", t.last().startsWith("error: Already shared"));
	ok("shared source not re-added to preset", !srcs(t.read("presets.json").presets.web.packages).includes("npm:s"));

	await t.cmd.handler("shared remove npm:s", t.ctx);
	ok("shared remove drops from settings", same(srcs(t.read("settings.json").packages), ["npm:z", "npm:b", "npm:x"]));

	await t.cmd.handler("use dup", t.ctx);
	ok("shared not duplicated when preset lists it too", same(srcs(t.read("settings.json").packages), ["npm:z", "npm:s", "npm:b"]));

	await t.cmd.handler("shared bogus npm:q", t.ctx);
	ok("bad shared op rejected", t.last().startsWith("error: Usage"));

	const badCfg = t.read("presets.json");
	badCfg.shared = "npm:oops";
	t.write("presets.json", badCfg);
	const before = t.text("settings.json");
	await t.cmd.handler("use web", t.ctx);
	ok("malformed shared refused", t.last().startsWith("error: Presets unavailable") && t.text("settings.json") === before);
}

// --- preset names that look like subcommands ------------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a"] },
		presets: {
			version: 2,
			active: "default",
			shared: ["npm:s"],
			default: "update",
			presets: {
				default: { packages: ["npm:a"] },
				shared: { packages: ["npm:sh"] },
				use: { packages: ["npm:u"] },
				update: { packages: ["npm:up"] },
			},
		},
	});

	await t.cmd.handler("shared", t.ctx);
	ok("'/preset shared' still lists shared", t.last().includes("Shared packages"));
	ok("same-named preset not switched", t.read("presets.json").active === "default");

	await t.cmd.handler("use shared", t.ctx);
	ok("'/preset use shared' switches", t.read("presets.json").active === "shared" && srcs(t.read("settings.json").packages).includes("npm:sh"));

	await t.cmd.handler("use use", t.ctx);
	ok("'/preset use use' switches to preset 'use'", t.read("presets.json").active === "use");

	await t.cmd.handler("use", t.ctx);
	ok("bare use lists presets (no UI)", t.last().includes("Presets:"));

	await t.cmd.handler("update", t.ctx);
	ok("'/preset update' still takes the update branch", t.read("presets.json").active === "use" && t.updates.length === 4);
}

// --- guards: bad input, failed reload, corrupt presets.json ----------------
{
	const t = await setup({
		settings: { packages: ["npm:a"], defaultModel: "x" },
		presets: { version: 2, active: "default", presets: { default: { packages: ["npm:a"] }, bad: { packages: "npm:oops" } } },
	});
	const before = t.text("settings.json");
	await t.cmd.handler("use bad", t.ctx);
	ok("malformed preset refused", t.last().startsWith("error:") && t.last().includes('"bad" packages'));
	ok("settings.json untouched", t.text("settings.json") === before);
	ok("active still default", t.read("presets.json").active === "default");
	ok("no .tmp left behind", !t.has("settings.json.tmp"));
}

{
	const t = await setup({
		settings: { packages: ["npm:a"], defaultModel: "x" },
		reloadThrows: true,
		presets: { version: 2, active: "default", presets: { default: { packages: ["npm:a"] }, web: { packages: ["npm:b"] } } },
	});
	const before = t.text("settings.json");
	await t.cmd.handler("use web", t.ctx);
	ok("reload failure reported", t.last().startsWith("error: Reload failed"));
	ok("settings.json rolled back", t.text("settings.json") === before);
	ok("active rolled back", t.read("presets.json").active === "default");
	ok("in-memory snapshot kept", t.read("presets.json").presets.default.packages[0] === "npm:a");
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: "{ not json" });
	const before = t.text("presets.json");
	await t.cmd.handler("default", t.ctx);
	ok("corrupt presets.json reports itself", t.last().startsWith("error: Presets unavailable") && t.last().includes("is not valid JSON"));
	ok("corrupt presets.json untouched", t.text("presets.json") === before);
}

// --- changes that must be undone together ----------------------------------
const scenarios = {
	version: 2,
	active: "default",
	presets: {
		default: { packages: ["npm:a"] },
		web: { packages: ["npm:b"], mcpMode: "custom", mcp: { mcpServers: { web: {} } } },
	},
};
for (const command of ["use web", "add npm:b", "remove npm:a", "shared add npm:c"]) {
	const t = await setup({
		settings: '{"packages":["npm:a"],"theme":"light"}\n',
		presets: scenarios,
		mcp: '{"mcpServers":{"original":{}}}\n',
		reloadThrows: true,
	});
	const files = ["settings.json", "mcp.json", "presets.json"];
	const before = files.map(t.text);
	await t.cmd.handler(command, t.ctx);
	ok(command + ": reload failure reported", t.reloads() === 1 && t.last().startsWith("error: Reload failed"));
	ok(command + ": every config file restored byte for byte", same(files.map(t.text), before));
}

{
	const t = await setup({ presets: scenarios, reloadThrows: true });
	await t.cmd.handler("use web", t.ctx);
	ok("failed switch restores missing files to their original state", !t.has("settings.json") && !t.has("mcp.json"));
	ok("missing settings do not wipe the active preset", same(t.read("presets.json"), scenarios));
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, idle: false });
	const before = t.text("presets.json");
	for (const op of ["use web", "add npm:b", "shared add npm:z", "update web"]) {
		await t.cmd.handler(op, t.ctx);
		ok(op + ": busy agent rejects reload before writing", t.last().startsWith("error:") &&
			t.reloads() === 0 && t.text("presets.json") === before && !t.has("settings.json.web.bak"));
	}
	await t.cmd.handler("add web npm:x", t.ctx);
	ok("editing an inactive preset while busy still works", t.read("presets.json").presets.web.packages.includes("npm:x"));
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios });
	const before = [t.text("settings.json"), t.text("presets.json")];
	// Pi invalidates the original ExtensionCommandContext before rebuilding resources.
	t.ctx.reload = async () => {
		Object.defineProperty(t.ctx, "ui", { get() { throw new Error("stale extension context"); } });
		throw new Error("resource loading failed");
	};
	await t.cmd.handler("use web", t.ctx);
	ok("rollback still runs after Pi invalidates ctx", same([t.text("settings.json"), t.text("presets.json")], before) &&
		!t.has("mcp.json") && t.last().includes("resource loading failed") && t.last().includes("Restart Pi"));
}

// --- read-only previews and prefix completion ------------------------------
{
	const t = await setup({ settings: { packages: ["npm:first"] } });
	await t.cmd.handler("list", t.ctx);
	ok("list labels active, default and count", t.last().includes("default [active, default]") && t.last().includes("1 package"));
	await t.cmd.handler("show", t.ctx);
	ok("first-run show uses the on-disk packages", t.last().includes("npm:first"));
	ok("first-run completion knows the default", t.cmd.getArgumentCompletions("use d")[0].value === "use default");
	ok("reading or completing never initializes presets.json", !t.has("presets.json") && t.reloads() === 0);
}

{
	const t = await setup({
		settings: { packages: ["npm:shared", "npm:live"] },
		presets: {
			version: 2,
			active: "work",
			shared: [{ source: "npm:shared", skills: [] }],
			presets: {
				work: { packages: ["npm:stale"] },
				default: {
					packages: [{ source: "npm:shared", skills: [] }, { source: "npm:dev" }, "npm:other"],
					defaultModel: "hidden-model",
					mcpMode: "custom",
					mcp: { mcpServers: { internal: { command: "hidden-command" } } },
				},
			},
		},
		files: { "mcp.json.tmp": "keep" },
	});
	const original = t.text("presets.json");
	await t.cmd.handler("show default", t.ctx);
	ok("preview counts shared once and distinguishes local packages", t.last().includes("3 packages") &&
		t.last().includes("Shared: npm:shared") && t.last().includes("Preset only: npm:dev, npm:other"));
	ok("preview shows override names without their values or MCP contents", t.last().includes("defaultModel") &&
		t.last().includes("MCP:") && !t.last().includes("hidden-") && !t.last().includes("internal"));
	await t.cmd.handler("show", t.ctx);
	ok("active preview reflects declared configuration", !t.last().includes("npm:live") && t.last().includes("npm:stale"));
	await t.cmd.handler("show nope", t.ctx);
	ok("show rejects unknown preset", t.last().startsWith("error: Unknown preset"));
	const complete = (prefix) => t.cmd.getArgumentCompletions(prefix)?.map((item) => item.value);
	ok("complete actions", same(complete("sh"), ["show", "shared"]));
	ok("complete names with full prefix", same(complete("use w"), ["use work"]));
	ok("complete removals from preset", complete("remove npm:").includes("remove npm:stale"));
	ok("complete a named preset's object entries", same(complete("remove default npm:d"), ["remove default npm:dev"]));
	ok("complete a second package", same(complete("remove default npm:dev npm:o"), ["remove default npm:dev npm:other"]));
	ok("complete shared removals", same(complete("shared remove "), ["shared remove npm:shared"]));
	ok("no completion for unknown name", t.cmd.getArgumentCompletions("show xyz") === null);
	ok("previews and completion do not write or clean up", t.text("presets.json") === original && t.has("mcp.json.tmp") && t.reloads() === 0);
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, hasUI: true });
	const before = t.text("presets.json");
	t.ctx.ui.select = async () => undefined;
	await t.cmd.handler("use", t.ctx);
	ok("cancelled selection does not change files", t.text("presets.json") === before && t.reloads() === 0);
	t.ctx.ui.select = async (_title, names) => names.find((name) => name === "web");
	await t.cmd.handler("use", t.ctx);
	ok("selecting a preset uses the same switch path", t.read("presets.json").active === "web" && t.reloads() === 1);
}

{
	const t = await setup({ settings: {}, presets: "{not-json" });
	ok("malformed configuration never interrupts completion", t.cmd.getArgumentCompletions("use ") === null);
}

// --- updates use independent in-memory settings -----------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a", "npm:new"], theme: "dark" },
		presets: { ...scenarios, shared: ["npm:s"] },
	});
	const before = t.text("settings.json");
	const cfg = t.text("presets.json");
	const during = [];
	t.hooks.update = () => during.push(t.text("settings.json"));
	await t.cmd.handler("update *", t.ctx);
	ok("each update gets the preset's effective packages", same(t.updates.map((u) => u.packages),
		[["npm:s", "npm:a"], ["npm:s", "npm:b"]]));
	ok("updates leave live settings untouched throughout", same(during, [before, before]) &&
		t.text("settings.json") === before && t.text("presets.json") === cfg && t.reloads() === 1);

	await t.cmd.handler("update web missing", t.ctx);
	ok("all update targets checked before any updates", t.last().startsWith("error:") && t.updates.length === 2);
	t.hooks.update = () => { throw new Error("offline test"); };
	await t.cmd.handler("update", t.ctx);
	ok("failed update stops and reports the failed preset", t.updates.length === 3 && t.last().startsWith('error: Update of "default"') &&
		t.last().includes("offline test") && t.reloads() === 1 && t.text("settings.json") === before);
}

{
	const t = await setup({ presets: scenarios });
	await t.cmd.handler("update web", t.ctx);
	ok("updating a preset needs no settings file", !t.has("settings.json") && same(t.updates[0].packages, ["npm:b"]));
}

// --- presets that share the live MCP configuration --------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a"] },
		presets: { version: 2, active: "default", presets: { default: {}, plain: {} } },
		mcp: { mcpServers: { first: {} } },
	});
	await t.cmd.handler("add npm:new", t.ctx);
	ok("package edits do not copy global MCP settings", !t.read("presets.json").presets.default.mcp);
	await t.cmd.handler("use plain", t.ctx);
	t.write("mcp.json", { mcpServers: { second: {} } });
	await t.shutdown({ reason: "quit" }, t.ctx);
	const { presets } = t.read("presets.json");
	ok("two presets without MCP keep sharing the live file", !presets.default.mcp && !presets.plain.mcp &&
		same(t.read("mcp.json").mcpServers, { second: {} }));
}

// --- package identity and resource filters ----------------------------------
{
	const filtered = { source: "npm:a", extensions: ["!extra.ts"], skills: [] };
	const t = await setup({ settings: { packages: [filtered] } });
	await t.cmd.handler("shared add npm:a npm:a", t.ctx);
	ok("sharing a package preserves filters and removes the local copy", same(t.read("presets.json").shared, [filtered]) &&
		same(t.read("presets.json").presets.default.packages, []) && same(t.read("settings.json").packages, [filtered]));
	await t.cmd.handler("add npm:b npm:b", t.ctx);
	ok("duplicate additions only persist once", same(t.read("presets.json").presets.default.packages, ["npm:b"]));
	await t.cmd.handler("add npm:b", t.ctx);
	await t.cmd.handler("shared add npm:a", t.ctx);
	await t.cmd.handler("remove npm:missing", t.ctx);
	ok("only a change to the effective package list reloads", t.reloads() === 1);
}

// --- invalid data and interrupted writes ----------------------------------
for (const invalid of [
	{ settings: "{" },
	{ settings: { packages: [{}] } },
	{ mcp: "[" },
	{ presets: { version: 2, presets: [] } },
	{ presets: { ...scenarios, shared: [{ source: " " }] } },
	{ presets: { ...scenarios, shared: [{ source: "npm:x", autoload: 1 }] } },
	{ presets: { ...scenarios, shared: [{ source: "npm:x", extensions: "oops" }] } },
	{ presets: { ...scenarios, active: "__proto__" } },
	{ presets: { ...scenarios, presets: { ...scenarios.presets, "../unsafe": {} } } },
	{ presets: { ...scenarios, presets: { ...scenarios.presets, web: { mcp: [] } } } },
]) {
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, ...invalid });
	const before = [t.text("settings.json"), t.text("presets.json")];
	await t.cmd.handler("use web", t.ctx);
	ok("rejected invalid configuration " + JSON.stringify(invalid), t.last().startsWith("error:") && t.reloads() === 0 &&
		same([t.text("settings.json"), t.text("presets.json")], before) && !t.has("settings.json.web.bak"));
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, mcp: {} });
	const files = ["settings.json", "mcp.json", "presets.json"];
	const before = files.map(t.text);
	// The private backup destination is unavailable. No live file should be touched.
	t.write("presets-backups", "occupied");
	await t.run("use web");
	ok("a backup error aborts before writing", t.last().startsWith("error:") &&
		t.reloads() === 0 && same(files.map(t.text), before));
}

// --- cleanup of leftovers --------------------------------------------------
{
	const t = await setup({
		settings: { packages: ["npm:a"] },
		presets: { version: 2, active: "default", presets: { default: { packages: ["npm:a"] }, web: { packages: ["npm:b"] } } },
		files: {
			"settings.json.tmp": "{}",
			"presets.json.tmp": "{}",
			"mcp.json.tmp": "{}",
			"settings.json.gone.bak": "old",
			"mcp.json.gone.bak": "old",
			"settings.json.web.bak": "keep",
			"settings.json.bak": "legacy",
			"notes.txt": "keep",
		},
	});

	await t.cmd.handler("default", t.ctx);
	await t.cmd.handler("shared", t.ctx);
	ok("queries leave temporary files and backups alone", t.has("settings.json.tmp") && t.has("mcp.json.gone.bak"));
	await t.cmd.handler("default web", t.ctx);
	ok("other temp files kept", t.has("settings.json.tmp") && t.has("presets.json.tmp") && t.has("mcp.json.tmp"));
	ok("unowned backups kept", t.has("settings.json.gone.bak") && t.has("mcp.json.gone.bak"));
	ok("live preset backup kept", t.has("settings.json.web.bak"));
	ok("legacy settings.json.bak kept", t.has("settings.json.bak"));
	ok("unrelated file kept", t.has("notes.txt"));
	ok("settings intact", t.read("settings.json").packages[0] === "npm:a");
}

// --- independent sessions and revision checks -------------------------------
{
	const a = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios });
	const b = await setup({ dir: a.dir, session: "B" });
	await a.run("use web");
	await b.run("add npm:stale");
	ok("a stale editor cannot change the new active preset", b.last().includes("another session") && b.reloads() === 0);
	await b.run("use web");
	const before = b.text("presets-state.json");
	await a.shutdown({ reason: "quit" }, a.ctx);
	ok("a former owner cannot restore default even with the same preset name", b.read("presets.json").active === "web" &&
		b.text("presets-state.json") === before);
	const c = await setup({ dir: b.dir, session: "C" });
	await c.shutdown({ reason: "quit" }, c.ctx);
	ok("a fresh observer never restores another session's preset", c.read("presets.json").active === "web");
	const rebound = await setup({ dir: b.dir, session: "B" });
	await rebound.shutdown({ reason: "quit" }, rebound.ctx);
	ok("the owner survives reload and restores default", b.read("presets.json").active === "default");
}

{
	const a = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, reloadThrows: true });
	a.hooks.reload = async () => {
		const b = await setup({ dir: a.dir, session: "B" });
		await b.run("use default");
		await b.run("add npm:new");
	};
	await a.run("use web");
	ok("a failed reload cannot roll back a newer revision", a.last().includes("Rollback skipped") &&
		a.read("settings.json").packages.includes("npm:new"));
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, hasUI: true });
	t.ctx.ui.select = async () => {
		t.write("settings.json", { packages: ["npm:external"] });
		return "web";
	};
	await t.run("use");
	ok("disk is checked again after selection", t.last().includes("changed") &&
		t.read("settings.json").packages[0] === "npm:external" && t.reloads() === 0);
	t.write("presets.lock", "123");
	await t.run("default web");
	ok("a concurrent writer's lock is respected", t.last().includes("locked") && t.text("presets.lock") === "123");
}

// --- self protection -------------------------------------------------------
{
	const self = { source: "git:github.com/example/pi-presets" };
	const pinned = { ...self, skills: [] };
	const t = await setup({ self, settings: { packages: [pinned, "npm:a"] }, presets: scenarios });
	await t.run("use web");
	ok("the actual package containing the extension survives the first switch", same(t.read("settings.json").packages, [pinned, "npm:b"]));
	ok("the switcher appears in shared only once", same(t.read("presets.json").shared, [pinned]));
	await t.run("shared remove " + self.source);
	ok("ordinary removal cannot disable the switcher", t.last().includes("protected") && t.reloads() === 1);
	await t.run("add web git:github.com/example/pi-presets@v3");
	ok("a version override cannot replace the running switcher", t.last().includes("protected"));
	await t.run("disable");
	ok("disabling requires an interactive confirmation", t.last().includes("interactive UI"));
	const owner = await setup({ dir: t.dir, self, hasUI: true, confirm: true });
	await owner.run("disable");
	ok("explicit confirmed disable unpins the switcher", same(owner.read("settings.json").packages, ["npm:b"]) &&
		owner.read("presets.json").shared.length === 0 && owner.asked.length === 1);
}

{
	const t = await setup({
		self: { path: "./switcher.ts" }, settings: { extensions: ["./switcher.ts"] },
		presets: { version: 2, active: "default", presets: { default: {}, web: { extensions: ["./x.ts"] } } },
	});
	await t.run("use web");
	ok("explicit user extension paths also survive an override", t.read("settings.json").extensions.includes("./switcher.ts"));
}

// --- deterministic settings and isolated MCP -------------------------------
{
	const original = { theme: "light", defaultModel: "original", extensions: ["./x.ts"], custom: 42 };
	const shared = { mcpServers: { common: { command: "common" } } };
	const privateMcp = { mcpServers: { private: { command: "private" } } };
	const t = await setup({
		settings: original, mcp: shared,
		presets: {
			version: 2,
			active: "default", base: { theme: "base" },
			presets: {
				default: {}, coding: { defaultModel: "code", defaultThinkingLevel: "high", theme: "dark", mcpMode: "custom", mcp: privateMcp },
				writing: { defaultModel: "write" }, quiet: { mcpMode: "disabled" },
			},
		},
	});
	await t.run("use writing");
	const direct = t.read("settings.json");
	await t.run("use coding");
	ok("custom mode applies the declared MCP configuration", same(t.read("mcp.json"), privateMcp));
	await t.run("use writing");
	const after = t.read("settings.json");
	ok("the target settings do not depend on the previous preset", same(after, direct) &&
		after.defaultThinkingLevel === undefined && after.theme === "base" && after.custom === 42);
	ok("private MCP never becomes shared", same(t.read("mcp.json"), shared));
	await t.run("use quiet");
	ok("disabled removes user servers and disables builtin MCP", same(t.read("mcp.json"), { mcpServers: {} }) &&
		t.read("settings.json").extensions.includes("-builtin:mcp"));
	await t.run("use coding");
	await t.run("use default");
	const settings = t.read("settings.json");
	ok("leaving disabled restores shared servers and original settings", same(t.read("mcp.json"), shared) &&
		same(settings.extensions, original.extensions) && settings.defaultModel === "original");
	ok("managed metadata is not written to Pi settings", !("mcpMode" in settings) && !("mcp" in settings) && !("extends" in settings));
}

{
	const t = await setup({ settings: {}, presets: scenarios });
	await t.run("use web");
	await t.run("use default");
	ok("missing shared MCP does not inherit a private file", same(t.read("mcp.json"), { mcpServers: {} }));
}

{
	const t = await setup({
		settings: { defaultThinkingLevel: "high" },
		presets: { version: 2, active: "work", presets: { work: { defaultThinkingLevel: "high" }, clean: {} } },
	});
	await t.run("apply");
	await t.run("use clean");
	ok("first apply retains a preexisting setting even when it matches the preset",
		t.read("settings.json").defaultThinkingLevel === "high");
}

// --- explicit sync vs apply -------------------------------------------------
{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios });
	await t.run("apply");
	const cfg = t.read("presets.json");
	cfg.presets.default.packages = ["npm:manual"];
	t.write("presets.json", cfg);
	await t.run("diff");
	ok("diff shows both directions without copying disk into the active declaration", t.last().includes("+ npm:manual") &&
		t.last().includes("- npm:a") && same(t.read("presets.json"), cfg));
	await t.run("create other");
	ok("metadata changes keep manual edits", same(t.read("presets.json").presets.default.packages, ["npm:manual"]));
	await t.run("apply");
	ok("apply writes the active declaration", same(t.read("settings.json").packages, ["npm:manual"]));
	t.write("settings.json", { packages: ["npm:external"] });
	await t.run("sync");
	ok("only explicit sync imports pi install edits", same(t.read("presets.json").presets.default.packages, ["npm:external"]));
	await t.run("use web");
	t.write("mcp.json", { mcpServers: { another: {} } });
	await t.shutdown({ reason: "quit" }, t.ctx);
	ok("quit leaves unsynced private MCP changes in place", t.read("presets.json").active === "web" && t.read("mcp.json").mcpServers.another);
	await t.run("sync");
	ok("sync imports custom MCP changes into the owning preset", same(t.read("presets.json").presets.web.mcp, t.read("mcp.json")));
}

// --- package identity, inheritance and CRUD --------------------------------
{
	const t = await setup({
		settings: {}, hasUI: true, confirm: true,
		presets: {
			version: 2,
			active: "default", shared: ["npm:@scope/tools@1.0.0", "git:github.com/u/repo@v1"],
			presets: {
				default: {}, dev: { theme: "dark", packages: ["npm:dev", "./tools/../local"] },
				web: {
					extends: "dev",
					packages: [{ source: "npm:@scope/tools@2.0.0", skills: [] }, "https://github.com/u/repo.git@v2", "./local"],
				},
			},
		},
	});
	await t.run("use web");
	const actual = t.read("settings.json");
	ok("child overrides by npm name, git repository and resolved local path", same(actual.packages, [
		{ source: "npm:@scope/tools@2.0.0", skills: [] }, "https://github.com/u/repo.git@v2", "npm:dev", "./local",
	]));
	ok("inheritance applies settings and warns about conflicts", actual.theme === "dark" && t.notify.some((n) => n.startsWith("warning: Preset overrides")));
	await t.run("add web npm:@scope/tools@3.0.0");
	ok("replacing a version preserves resource filters", same(t.read("settings.json").packages[0], { source: "npm:@scope/tools@3.0.0", skills: [] }));
	await t.run("add dev npm:parent");
	ok("edits to an active ancestor reload the child", t.read("settings.json").packages.includes("npm:parent"));
	await t.run("rename dev baseDev");
	ok("rename rewrites parent references", t.read("presets.json").presets.web.extends === "baseDev");
	await t.run("delete baseDev");
	ok("a referenced preset cannot be deleted", t.last().includes("inherited") && t.asked.length === 0);
	await t.run("clone web independent");
	await t.run("add baseDev npm:later");
	await t.run("show independent");
	ok("a clone is detached from the original parent", !t.last().includes("npm:later") && t.last().includes("npm:parent"));
	await t.run("create child web");
	await t.run("rename web frontend");
	const cfg = t.read("presets.json");
	ok("rename updates active preset and descendants", cfg.active === "frontend" && cfg.presets.child.extends === "frontend" &&
		t.read("presets-state.json").active === "frontend");
	await t.run("rename default starter");
	ok("renaming implicit default preserves the exit target", t.read("presets.json").default === "starter");
	await t.run("remove npm:parent");
	ok("inherited package removal affects just this child", !t.read("settings.json").packages.includes("npm:parent") &&
		t.read("presets.json").presets.baseDev.packages.includes("npm:parent"));
	await t.run("add npm:test@1 npm:test@2");
	ok("conflicts within one command are rejected", t.last().includes("Conflicting sources"));
	await t.run("use child");
	await t.run("update child child");
	ok("update uses the resolved child once", t.updates.length === 1 && same(t.updates[0].packages, t.read("settings.json").packages));
}

for (const presets of [
	{ a: { extends: "b" }, b: { extends: "a" } },
	{ a: { extends: "missing" } },
	{ a: { mcpMode: "custom" } },
	{ a: { mcpMode: "bogus" } },
]) {
	const t = await setup({ presets: { version: 2, active: "a", presets }, settings: {} });
	await t.run("apply");
	ok("invalid inheritance or MCP rejected without writing " + JSON.stringify(presets), t.last().startsWith("error:") &&
		t.reloads() === 0 && !t.has("presets-state.json") && !t.has("presets-backups"));
}

// --- independent backup history and confirmed restore ----------------------
{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, hasUI: true, confirm: true,
		files: { "settings.json.2026-12-01.bak": "user data" } });
	await t.run("use web");
	const [id] = t.backups();
	await t.run("backups");
	ok("history lists only the private backup", t.last() === "info: " + id);
	await t.run("restore ../outside");
	ok("restore requires a valid snapshot ID", t.last().startsWith("error:") && !t.asked.length);
	await t.run("restore " + id);
	ok("confirmed restore recovers settings, presets and missing MCP", t.asked.length === 1 &&
		same(t.read("settings.json").packages, ["npm:a"]) && t.read("presets.json").active === "default" && !t.has("mcp.json"));
	ok("restore creates its own backup and never touches user backups", t.backups().length === 2 &&
		t.text("settings.json.2026-12-01.bak") === "user data");
	const cancel = await setup({ dir: t.dir, hasUI: true, confirm: false });
	await cancel.run("restore " + id);
	ok("cancelled restore is read-only", cancel.backups().length === 2 && !cancel.reloads());
}

// --- partial writes, damaged live files, managed settings -------------------
{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, mcp: {} });
	const store = createStore(t.dir);
	const { raw } = store.load();
	let error;
	try {
		// Fail JSON encoding of the second file after the first was replaced.
		store.commit(raw, { settings: { packages: ["npm:b"] }, mcp: { invalid: 1n } });
	} catch (e) {
		error = e;
	}
	ok("interrupted multi-file commits restore the exact original files", error?.message.includes("restored") &&
		same(store.snapshot(), raw) && !t.has("presets.lock"));
}

{
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, hasUI: true, confirm: true });
	await t.run("use web");
	const [id] = t.backups();
	t.write("presets.json", "{invalid");
	await t.run("backups");
	ok("history is accessible even with corrupt live files", t.last().includes(id));
	await t.run("restore " + id);
	ok("an intact backup repairs a malformed configuration", same(t.read("presets.json"), scenarios) && t.reloads() === 2);
}

{
	const t = await setup({
		settings: { theme: "old", packages: ["npm:a"] },
		presets: { version: 2, active: "default", base: { theme: "base" }, shared: ["npm:s"], presets: {
			default: { packages: ["npm:a"] }, custom: { extends: "default", defaultModel: "model" },
		} },
	});
	await t.run("use custom");
	t.write("settings.json", { packages: ["npm:a", "npm:b"], theme: "live", unrelated: 123 });
	await t.run("sync");
	const synced = t.read("presets.json").presets.custom;
	ok("sync stores deltas and does not flatten inheritance", synced.extends === "default" &&
		same(synced.packages, ["npm:b"]) && same(synced.exclude, ["npm:s"]));
	ok("sync records settings changes and absences without importing unrelated fields", synced.theme === "live" &&
		synced.unset.includes("defaultModel") && !("unrelated" in synced));
	await t.run("use default");
	await t.run("use custom");
	const live = t.read("settings.json");
	ok("synced deltas survive a round trip", same(live.packages, ["npm:a", "npm:b"]) && live.theme === "live" &&
		!("defaultModel" in live) && live.unrelated === 123);
}

// --- guided commands use the same handlers as typed commands ----------------
async function menuSetup(options = {}) {
	const t = await setup({ settings: { packages: ["npm:a"] }, presets: scenarios, hasUI: true, confirm: false, ...options });
	const dialogs = [];
	async function run(args, ...answers) {
		t.ctx.ui.select = async (title, items) => {
			dialogs.push({ title, items });
			const answer = answers.shift();
			if (answer === undefined) return undefined;
			return items.find((s) => s === answer || s.startsWith(answer + " "));
		};
		t.ctx.ui.input = async (title, placeholder) => {
			dialogs.push({ title, placeholder });
			return answers.shift();
		};
		await t.run(args);
		if (answers.length) throw new Error("Unused menu answers for " + (args || "/preset") + ": " + t.last());
	}
	return { ...t, dialogs, run, choose: (...answers) => run("", ...answers) };
}

{
	const t = await menuSetup();
	const snapshot = createStore(t.dir).snapshot();
	await t.choose(undefined);
	const menu = t.dialogs[0].items;
	const completions = t.cmd.getArgumentCompletions("");
	ok("the menu and completions cover every action with matching descriptions", completions.length === 19 &&
		completions.every(({ label, description }) => menu.some((s) => s.startsWith(label + " ") && description.startsWith(s.slice(label.length).trim()))));
	ok("Chinese terms complete to invokable English commands", t.cmd.getArgumentCompletions("切换").some((item) => item.value === "use") &&
		t.cmd.getArgumentCompletions("shared 移除")[0].value === "shared remove");
	ok("preset completions explain scope and count", t.cmd.getArgumentCompletions("use d")[0].description === "全局当前 · 默认 · 1 个包 · MCP 共享");
	ok("delete completion omits protected names", same(t.cmd.getArgumentCompletions("delete ").map((item) => item.value), ["delete web"]));
	await t.choose("help");
	ok("help includes syntax and explanations", t.last().includes("/preset create <name> [parent]") && t.last().includes("新建预设"));
	await t.choose("list");
	ok("the list action does not require an argument", t.last().includes("default [active, default]"));
	await t.choose("show", "web");
	ok("guided show uses the selected preset", t.last().includes("npm:b"));
	await t.choose("diff", "web");
	ok("guided diff previews the selected target", t.last().includes("+ npm:b"));
	await t.choose("use", undefined);
	await t.choose("update", undefined);
	await t.choose("create", "scratch", undefined);
	await t.choose("rename", "web", undefined);
	await t.choose("add", "default", "   ");
	await t.choose("remove", "default", undefined);
	await t.choose("shared", undefined);
	await t.choose("apply");
	await t.choose("sync");
	ok("cancel at any step leaves disk, updates and reloads alone", same(createStore(t.dir).snapshot(), snapshot) &&
		t.reloads() === 0 && !t.updates.length && !t.backups().length && t.asked.length === 2 &&
		!t.notify.some((message) => message.startsWith("error:")));
	const count = t.dialogs.length;
	await t.run("help");
	await t.run("show web");
	await t.run("default");
	await t.run("shared");
	ok("complete typed commands bypass the menu", t.dialogs.length === count && t.last().includes("Shared packages"));
}

{
	const t = await menuSetup();
	await t.choose("create", "child", "web");
	await t.choose("clone", "child", "copy");
	await t.run("rename copy", "independent");
	const cfg = t.read("presets.json");
	ok("guided create, clone and partial rename preserve normal semantics", cfg.presets.child.extends === "web" &&
		!cfg.presets.independent.extends && same(cfg.presets.independent.packages, ["npm:b"]));
	await t.choose("delete", "child");
	ok("guided delete hides protected presets and still confirms", same(t.dialogs.at(-1).items, ["child", "independent"]) &&
		t.asked[0].includes("child") && t.read("presets.json").presets.child);
	await t.choose("default", "child");
	ok("the default action can set the exit target", t.read("presets.json").default === "child");
	await t.choose("use", "web");
	ok("guided use applies the preset once", t.read("presets.json").active === "web" && t.reloads() === 1);
	await t.choose("update", "child");
	ok("single-target update does not update every preset", t.updates.length === 1 && same(t.updates[0].packages, ["npm:b"]));
	await t.choose("update", "全部预设");
	ok("guided update can update all presets", t.updates.length === 5);
}

{
	const self = { source: "npm:switcher" };
	const t = await menuSetup({ self, settings: { packages: [self.source, "npm:a"] } });
	await t.choose("add", "web", "npm:new npm:other");
	await t.run("remove web", "npm:new");
	ok("guided package editing targets the selected preset without reloading another", t.reloads() === 0 &&
		same(t.read("presets.json").presets.web.packages, ["npm:b", "npm:other"]));
	await t.choose("shared", "add", "npm:a");
	await t.choose("shared", "list");
	ok("a local package can be shared without retyping its source", t.last().includes("npm:a"));
	await t.choose("shared", "remove", "npm:a");
	ok("the shared removal picker hides the switcher", same(t.dialogs.at(-1).items, ["npm:a"]) &&
		same(t.read("settings.json").packages, [self.source]));
	await t.choose("remove", "default");
	ok("an empty removal list yields a useful notice", t.last().includes("没有可移除的包"));
	await t.choose("disable");
	ok("guided disable still requires confirmation", t.asked.length === 1 && same(t.read("settings.json").packages, [self.source]));
}

{
	const t = await menuSetup({ confirm: true });
	await t.choose("restore");
	ok("missing backups do not open an empty dialog", t.last().includes("还没有") && t.dialogs.length === 1);
	await t.run("create extra");
	const [id] = t.backups();
	t.write("presets.json", "{broken");
	await t.choose("restore", id);
	ok("the recovery menu works even when live JSON cannot load", t.asked[0].includes(id) &&
		same(t.read("presets.json"), scenarios) && t.reloads() === 1);
}

if (failed > 0) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
await import("./session.mjs");
console.log("all checks passed");
