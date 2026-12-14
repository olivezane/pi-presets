import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { Catalog, messageOf, packageKey, sourceOf } from "./model.mjs";
import { createStore } from "./files.mjs";
import { hasDrift, plan, sync } from "./runtime.mjs";
import { deletionBlock, describe, editPackages, manage, names, requireName, show } from "./actions.mjs";
import { actionCompletions, chooseAction, chooseBackup, help, isAction, promptArgs } from "./menu.mjs";
import { choices, preview, projectPrefix, summary as describeChoice } from "./choices.mjs";
import { createSession } from "./session.mjs";

function complete(prefix, load, store) {
  const words = prefix.trimStart().split(/\s+/);
  const fragment = words.pop();
  const [action, target] = words;
  const suggest = (values, describeItem) => {
    const matches = [...new Set(values)].filter((s) => s.startsWith(fragment) && !/\s/.test(s));
    return matches.length ? matches.map((label) => ({
      label, value: [...words, label].join(" "), description: describeItem?.(label),
    })) : null;
  };
  if (!action) return actionCompletions(fragment);
  if (action === "shared" && !target) return actionCompletions(fragment, true);
  if (action === "restore" && !target) return suggest(store.listBackups());
  const data = load();
  const { cfg, catalog } = data;
  const all = names(cfg);
  const describePreset = (name) => name === "*" ? "更新所有预设" : describeChoice(data, name);
  if (!target && ["use", "show", "diff"].includes(action)) return suggest(choices(data), describePreset);
  if (!target && action === "delete") return suggest(all.filter((name) => !deletionBlock(cfg, name)), describePreset);
  if (!target && ["default", "add", "rename", "clone"].includes(action)) return suggest(all, describePreset);
  if (action === "create" && words.length === 2) return suggest(all, describePreset);
  if (action === "update" && !words.includes("*")) return suggest(target ? all.filter((s) => !words.slice(1).includes(s)) : ["*", ...all], describePreset);
  const remaining = (list, from) => list.filter((item) => catalog.key(item) !== catalog.selfKey)
    .map(sourceOf).filter((s) => !words.slice(from).includes(s));
  if (action === "shared" && target === "remove") return suggest(remaining(cfg.shared ?? [], 2));
  if (action === "shared" && target === "add") return suggest(remaining(cfg.presets[cfg.active]?.packages ?? [], 2));
  if (action === "remove") {
    const named = all.includes(target);
    const list = catalog.resolve(named ? target : cfg.active).packages;
    return suggest([...(target ? [] : all), ...remaining(list, named ? 2 : 1)]);
  }
  return null;
}

function idle(ctx) {
  if (!ctx.isIdle()) throw new Error("Pi is busy. Try again when the agent is idle.");
}

async function reload(ctx, restore) {
  try {
    await ctx.reload();
  } catch (error) {
    const result = restore ? ". " + restore() : "";
    throw new Error("Reload failed: " + messageOf(error) + result + " Restart Pi if commands stop responding.");
  }
}

const owner = (ctx) => [process.pid, performance.timeOrigin, ctx.sessionManager.getSessionId()].join("/");

export function registerPresets(pi, { dir, self, identity, update, selector, configDir = ".pi", argv }) {
  const store = createStore(dir);
  const key = identity ?? ((source) => packageKey(source, dir));
  let seen;
  try {
    seen = store.revision();
  } catch {
    // Report corrupt files on command invocation, not from the extension factory.
  }

  function stale() {
    try {
      return seen !== store.revision();
    } catch {
      return true;
    }
  }

  const session = createSession(pi, { load, stale, configDir, argv });
  pi.registerShortcut("ctrl+shift+u", {
    description: "选择预设，Tab 预览差异",
    handler(ctx) {
      if (!ctx.isIdle()) return ctx.ui.notify("请等 Pi 空闲后再切换预设。", "warning");
      pi.sendUserMessage("/preset use", { expandPromptTemplates: true });
    },
  });

  function prepare(data) {
    const { cfg, settings, state } = data;
    const original = structuredClone(cfg);
    const catalog = new Catalog(cfg, settings, key, self());
    return { ...data, dir, project: session.project, catalog, original, revision: state.revision ?? null };
  }

  function load() {
    try {
      return prepare(store.load());
    } catch (error) {
      throw new Error("Presets unavailable: " + messageOf(error));
    }
  }

  function save(data, payload = {}) {
    const revision = randomUUID();
    const state = { ...(payload.state ?? data.state), version: 1, revision };
    const restore = store.commit(data.raw, { cfg: data.cfg, ...payload, state });
    seen = revision;
    return () => {
      seen = data.revision;
      return restore();
    };
  }

  function apply(ctx, data, name, quitting = false) {
    if (!quitting) idle(ctx);
    const next = plan(data, name);
    const change = !quitting && session.prepare(data, name, ctx, next.settings);
    data.cfg.active = name;
    const changes = { settings: next.settings, state: { ...next.state, owner: quitting ? null : owner(ctx) } };
    if (!equal(data.mcp, next.mcp)) changes.mcp = next.mcp;
    const restore = save(data, changes);
    if (quitting) return;
    if (next.target.conflicts.size) ctx.ui.notify("Preset overrides: " + [...next.target.conflicts].join(", "), "warning");
    ctx.ui.notify('Preset "' + name + '" applied. Reloading...', "info");
    return session.reload(seen, change, () => reload(ctx, restore));
  }

  async function run(args, ctx) {
    let [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    const interactive = ctx.hasUI && typeof ctx.ui.select === "function";
    const fromMenu = !action && interactive;
    if (fromMenu) {
      action = await chooseAction(ctx.ui);
      if (!action) return;
    }
    // Recovery must work even if a live JSON file no longer parses.
    if (action === "backups" && !rest.length) {
      return ctx.ui.notify(store.listBackups().join("\n") || "No backups.", "info");
    }
    if (action === "restore") {
      idle(ctx);
      if (!ctx.hasUI) throw new Error("Restoring a backup needs the interactive UI.");
      if (rest.length > 1 || (!interactive && !rest.length)) throw new Error("Usage: /preset restore <backup-id>");
      const raw = store.snapshot();
      const id = rest[0] ?? await chooseBackup(ctx.ui, store.listBackups());
      if (!id) return;
      const old = prepare(store.readBackup(id));
      if (!await ctx.ui.confirm(`恢复备份 ${id}？`, "将替换预设、用户设置和 MCP 配置。恢复前会备份当前文件。")) return;
      const { catalog, cfg, settings, mcp, state } = old;
      if (catalog.selfKey && !settings.packages?.some((e) => catalog.key(e) === catalog.selfKey)) {
        const entry = cfg.shared.find((e) => catalog.key(e) === catalog.selfKey);
        settings.packages = [...(settings.packages ?? []), entry];
      }
      const change = cfg.active && session.prepare(old, cfg.active, ctx, settings);
      const undo = save({ raw, cfg, revision: seen }, { settings, mcp: mcp ?? null, state: { ...state, owner: owner(ctx) } });
      return session.reload(seen, change, () => reload(ctx, undo));
    }
    const data = load();
    if (action && !isAction(action) && !rest.length && choices(data).includes(action)) {
      rest = [action];
      action = "use";
    }
    if (interactive) {
      const select = ctx.mode === "tui" && selector ? () => selector(ctx.ui, data, session.name) : undefined;
      rest = await promptArgs(ctx.ui, data, action, rest, fromMenu, select);
      if (!rest) return;
    }
    const [first] = rest;
    const { cfg, settings, state, catalog } = data;
    const all = names(cfg);
    const active = cfg.active;
    const summary = "Presets: " + (all.join(", ") || "(none)") + " (active: " + (active ?? "-") + ")";
    const info = (text) => ctx.ui.notify(text, "info");
    const needActive = () => {
      if (!active) throw new Error("No active preset. Use /preset use <name>.");
      return active;
    };
    if (!action || action === "help") return info(help + "\n" + summary);
    if (["list", "sync", "apply", "disable", "backups"].includes(action) && rest.length) throw new Error("Usage: /preset " + action);
    if (["show", "use", "diff", "default"].includes(action) && rest.length > 1) throw new Error("Expected a single name or ID.");
    if (action === "list") return info(choices(data).map((name) => name.startsWith(projectPrefix)
      ? name + " · " + describeChoice(data, name) : describe(data, name)).join("\n") || "No presets.");
    if (first?.startsWith(projectPrefix)) {
      if (action === "show" || action === "diff") return info(preview(data, first));
      if (action === "use") {
        idle(ctx);
        return session.useProject(ctx, data, first);
      }
    }
    if (action === "show") return info(show(data, requireName(cfg, first ?? needActive())));
    if (action === "diff") return info(preview(data, first ?? needActive()));
    if (action === "shared" && (!first || (first === "list" && rest.length === 1))) {
      return info("Shared packages: " + ((cfg.shared ?? []).map(sourceOf).join(", ") || "(none)"));
    }
    if (action === "default" && !first) return info("Default preset: " + (cfg.default ?? "default"));

    // A deliberate switch can take ownership. Edits based on a stale session cannot.
    if (data.revision !== seen && action !== "use") {
      throw new Error("Presets changed in another session. Run /reload or choose /preset use <name>.");
    }
    const protectDisk = () => {
      if (hasDrift(data)) throw new Error("Disk settings changed. Review /preset diff, then /preset sync or /preset apply.");
    };

    if (action === "use") {
      if (!first) return info(summary);
      requireName(cfg, first);
      protectDisk();
      return apply(ctx, data, first);
    }
    if (action === "sync" || action === "apply") {
      needActive();
      if (action === "sync") sync(data);
      return apply(ctx, data, active);
    }
    if (action === "default") {
      cfg.default = requireName(cfg, first);
      save(data);
      return info('Default preset set to "' + first + '".');
    }
    if (["create", "clone", "rename", "delete"].includes(action)) {
      if (await manage(ctx, data, action, rest)) {
        save(data);
        if (action === "rename") session.rename(ctx, first, rest[1]);
        info("Presets saved. Active: " + (cfg.active ?? "-"));
      }
      return;
    }
    if (["add", "remove", "shared"].includes(action)) {
      const before = active && catalog.resolve(active).packages;
      editPackages(data, action, rest);
      if (equal(data.original, cfg)) return info("No packages changed.");
      if (active && !equal(before, catalog.resolve(active).packages)) {
        protectDisk();
        return apply(ctx, data, active);
      }
      save(data);
      return info("Packages saved.");
    }
    if (action === "update") {
      const targets = !rest.length || (rest.length === 1 && first === "*") ? all : [...new Set(rest)];
      for (const name of targets) requireName(cfg, name);
      idle(ctx);
      for (const name of targets) {
        info('Updating packages of "' + name + '"...');
        try {
          await update({ ...settings, packages: catalog.resolve(name).packages });
        } catch (error) {
          throw new Error('Update of "' + name + '" failed: ' + messageOf(error));
        }
      }
      info("Preset updates done. Reloading...");
      return reload(ctx);
    }
    if (action === "disable") {
      idle(ctx);
      if (!catalog.selfKey) throw new Error("This instance is not installed as a user package.");
      if (!ctx.hasUI) throw new Error("Disabling pi-presets needs the interactive UI.");
      if (!await ctx.ui.confirm("停用 pi-presets？", "将从用户包列表和预设中移除切换器。重新安装后才能再用 /preset。")) return;
      const other = (entry) => catalog.key(entry) !== catalog.selfKey;
      cfg.shared = cfg.shared.filter(other);
      settings.packages = (settings.packages ?? []).filter(other);
      const undo = save(data, { settings, state: { ...state, owner: null, applied: undefined } });
      return reload(ctx, undo);
    }
    throw new Error('Unknown action "' + action + '". Run /preset for help.');
  }

  pi.registerCommand("preset", {
    description: "切换和管理插件预设。直接回车打开操作菜单。",
    getArgumentCompletions: (prefix) => {
      try {
        return complete(prefix, load, store);
      } catch {
        return null;
      }
    },
    handler: async (args, ctx) => {
      // Pi invalidates the old context before it finishes reloading resources.
      const ui = ctx.ui;
      try {
        await run(args, ctx);
      } catch (error) {
        ui.notify(messageOf(error), "error");
      }
    },
  });

  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason !== "quit") return;
    try {
      const data = load();
      const { cfg, state, revision } = data;
      if (revision !== seen || state.owner !== owner(ctx) || state.active !== cfg.active || hasDrift(data)) return;
      const fallback = cfg.default ?? "default";
      if (cfg.active !== fallback && names(cfg).includes(fallback)) apply(ctx, data, fallback, true);
    } catch (error) {
      ctx.ui.notify("Could not restore the default preset: " + messageOf(error), "warning");
    }
  });
}
