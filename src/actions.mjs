import { own, sourceOf, validateName } from "./model.mjs";

const looksLikeSource = (token) => /[:\\/]/.test(token) || /^[.~]/.test(token) || /\.[cm]?[tj]s$/.test(token);
export const names = (cfg) => Object.keys(cfg.presets);

export function requireName(cfg, name) {
  if (!name || !own(cfg.presets, name)) {
    throw new Error('Unknown preset "' + (name ?? "") + '". Available: ' + names(cfg).join(", "));
  }
  return name;
}

function create(cfg, name, preset) {
  validateName(name);
  if (own(cfg.presets, name)) throw new Error("Preset already exists: " + name);
  cfg.presets[name] = preset;
}

export function deletionBlock(cfg, name) {
  if (name === cfg.active) return 'Cannot delete the active preset "' + name + '". Switch first.';
  if (name === (cfg.default ?? "default")) return 'Cannot delete the default preset "' + name + '". Change it first.';
  const children = names(cfg).filter((key) => cfg.presets[key].extends === name);
  if (children.length) return "Still inherited by: " + children.join(", ");
}

export async function manage(ctx, data, action, args) {
  const { cfg, catalog, state } = data;
  const [name, other] = args;
  if (!name || args.length > 2 || (action === "delete" && other)) throw new Error("Check /preset help for usage.");
  if (action === "create") {
    create(cfg, name, other ? { extends: requireName(cfg, other), packages: [] } : { packages: [] });
    return true;
  }
  requireName(cfg, name);
  if (action === "clone") {
    // The clone inherits base.session again. Avoid appending its instructions twice.
    const { overrides, unset, mode, custom, packages, session } = catalog.resolve(name, { includeBaseSession: false });
    const copy = { ...overrides, mcpMode: mode };
    if (Object.keys(session).length) copy.session = session;
    if (unset.size) copy.unset = [...unset];
    if (mode === "custom") copy.mcp = custom;
    create(cfg, other, copy);
    catalog.syncPackages(other, packages);
    return true;
  }
  if (action === "rename") {
    create(cfg, other, cfg.presets[name]);
    for (const p of Object.values(cfg.presets)) {
      if (p.extends === name) p.extends = other;
    }
    if (cfg.active === name) cfg.active = other;
    if (state.active === name) state.active = other;
    if ((cfg.default ?? "default") === name) cfg.default = other;
  } else {
    const reason = deletionBlock(cfg, name);
    if (reason) throw new Error(reason);
    if (!ctx.hasUI) throw new Error("Deleting a preset needs the interactive UI for confirmation.");
    if (!await ctx.ui.confirm(`删除预设 ${name}？`, "删除后仍会保留历史备份。")) {
      ctx.ui.notify("Deletion cancelled.", "info");
      return false;
    }
  }
  delete cfg.presets[name];
  return true;
}

function editList(catalog, items, op, sources, inherited) {
  const index = new Map(items.map((item) => [catalog.key(item), item]));
  const supplied = new Map();
  for (const source of sources) {
    const id = catalog.key(source);
    if (id === catalog.selfKey) {
      if (op === "add" && source === catalog.self.source) continue;
      throw new Error("pi-presets is protected. Use /preset disable to unload it.");
    }
    if (supplied.has(id) && supplied.get(id) !== source) throw new Error("Conflicting sources for " + id);
    supplied.set(id, source);
    if (op === "remove") {
      index.delete(id);
      continue;
    }
    const existing = index.get(id) ?? inherited.get(id);
    index.set(id, typeof existing === "object" ? { ...existing, source } : source);
  }
  return [...index.values()];
}

export function editPackages(data, action, args) {
  const { cfg, catalog } = data;
  const shared = action === "shared";
  const op = shared ? args[0] : action;
  if (op !== "add" && op !== "remove") throw new Error("Usage: /preset shared add|remove <source...>");
  let target = cfg.active;
  let sources = shared ? args.slice(1) : args;
  if (!shared && args.length && own(cfg.presets, args[0])) {
    target = args[0];
    sources = args.slice(1);
    if (op === "remove" && !sources.length) throw new Error("To delete this preset use /preset delete " + target + ".");
  } else if (!shared && args.length && !looksLikeSource(args[0])) {
    if (op !== "add" || args.length < 2) throw new Error("Not a preset or a package: " + args[0]);
    target = args[0];
    create(cfg, target, { packages: [] });
    sources = args.slice(1);
  }
  if (sources.length === 0) throw new Error("Name at least one package to " + op + ".");
  if (!shared && !target) throw new Error("No active preset. Use /preset use <name>.");
  const local = target ? cfg.presets[target] : undefined;
  const entries = shared ? cfg.shared ?? [] : local.packages ?? [];
  const available = new Map(catalog.resolve(target).packages.map((item) => [catalog.key(item), item]));
  if (!shared && op === "add") {
    for (const src of sources) {
      if (cfg.shared?.some((item) => sourceOf(item) === src) && !entries.some((e) => catalog.key(e) === catalog.key(src))) {
        throw new Error("Already shared: " + src);
      }
    }
  }
  const next = editList(catalog, entries, op, sources, available);
  if (shared) {
    cfg.shared = next;
    if (op === "add" && local?.packages) {
      local.packages = local.packages.filter((entry) => !sources.includes(sourceOf(entry)));
    }
  } else {
    local.packages = next;
    const ids = new Set(sources.map(catalog.key));
    if (op === "add" && local.exclude) local.exclude = local.exclude.filter((s) => !ids.has(catalog.key(s)));
    if (op === "remove") {
      for (const source of sources) {
        const id = catalog.key(source);
        if (available.has(id) && !entries.some((e) => catalog.key(e) === id)) {
          (local.exclude ??= []).push(source);
        }
      }
    }
  }
}

export function describe(data, name) {
  const { cfg, catalog } = data;
  const flags = [];
  if (name === cfg.active) flags.push("active");
  if (name === (cfg.default ?? "default")) flags.push("default");
  const count = catalog.resolve(name).packages.length;
  const parent = cfg.presets[name].extends;
  return name + (flags.length ? " [" + flags.join(", ") + "]" : "") +
    " — " + count + (count === 1 ? " package" : " packages") + (parent ? " (extends " + parent + ")" : "");
}

export function sessionDetails(session) {
  const lines = [];
  if (session.tools) lines.push("Tools: " + (session.tools.join(", ") || "(none)"));
  if (session.instructions) lines.push("Instructions: inline");
  if (session.instructionsFile) lines.push("Instructions files: " + [session.instructionsFile].flat().join(", "));
  return lines;
}

export function show(data, name) {
  const { catalog } = data;
  const { packages, origins, conflicts, overrides, mode, session } = catalog.resolve(name);
  const list = (filter) => packages.filter((p) => filter(origins.get(catalog.key(p)))).map(sourceOf).join(", ") || "(none)";
  return [
    describe(data, name),
    "Shared: " + list((layer) => layer === null),
    "Inherited: " + list((layer) => layer && layer !== name),
    "Preset only: " + list((layer) => layer === name),
    "Settings overrides: " + (Object.keys(overrides).join(", ") || "(none)"),
    "MCP: " + mode,
    ...sessionDetails(session),
    ...(conflicts.size ? ["Overridden packages: " + [...conflicts].join(", ")] : []),
  ].join("\n");
}
