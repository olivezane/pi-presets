import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { isObject, own, sourceOf } from "./model.mjs";

const emptyMcp = () => ({ mcpServers: {} });
const pick = (obj, keys) => Object.fromEntries(keys.filter((key) => own(obj, key)).map((key) => [key, obj[key]]));
const hash = (value) => createHash("sha256").update(JSON.stringify(value, (_key, item) =>
  isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)).digest("hex");

function fingerprint(settings, mcp, managed, watchMcp) {
  return hash([settings.packages ?? [], pick(settings, managed), watchMcp ? mcp : null]);
}

export function hasDrift({ settings, mcp, state }) {
  if (!state.applied) return false;
  return state.applied !== fingerprint(settings, mcp, state.managed, state.watchMcp);
}

// Restore the settings hidden by the last application, including absent keys.
function baseline({ state, settings }) {
  if (!state.managed) return settings;
  const result = { ...settings };
  for (const key of state.managed) delete result[key];
  return { ...result, ...state.previous };
}

export function plan(data, name) {
  const { catalog, cfg, state, mcp } = data;
  const target = catalog.resolve(name);
  const base = baseline(data);
  const settings = { ...base, ...target.overrides, packages: target.packages };
  for (const key of target.unset) delete settings[key];
  const keys = new Set([...target.unset, ...Object.keys(target.overrides)]);

  // A package installed in settings.packages is pinned by Catalog. Also keep
  // the command reachable if explicitly installed via settings.extensions.
  if (catalog.self?.extension && !settings.extensions?.includes(catalog.self.extension)) {
    settings.extensions = [...(settings.extensions ?? []), catalog.self.extension];
    keys.add("extensions");
  }
  if (target.mode === "disabled") {
    const extensions = settings.extensions ?? [];
    if (!Array.isArray(extensions)) throw new Error("Invalid extensions list.");
    settings.extensions = [...extensions.filter((s) => !/^[+-]?builtin:mcp$/.test(s)), "-builtin:mcp"];
    keys.add("extensions");
  }

  const oldMode = state.mode ?? (cfg.active ? catalog.resolve(cfg.active).mode : "shared");
  // The live file is a source of shared data only when a shared preset owns it.
  const shared = cfg.sharedMcp ?? (oldMode === "shared" ? mcp : state.sharedMcp);
  let nextMcp;
  if (target.mode === "disabled") nextMcp = emptyMcp();
  else if (target.mode === "custom") nextMcp = target.custom;
  else nextMcp = shared ?? (mcp === undefined ? undefined : emptyMcp());

  const managed = [...keys].sort();
  const watchMcp = target.mode !== "shared" || cfg.sharedMcp !== undefined;
  const nextState = {
    active: name,
    managed,
    previous: pick(base, managed),
    mode: target.mode,
    sharedMcp: target.mode === "shared" || cfg.sharedMcp ? undefined : shared,
    watchMcp,
    applied: fingerprint(settings, nextMcp, managed, watchMcp),
  };
  return { settings, mcp: nextMcp, state: nextState, target };
}

// Only this explicit command imports disk changes into user declarations.
export function sync(data) {
  const { cfg, state, settings, mcp, catalog } = data;
  const name = cfg.active;
  const preset = cfg.presets[name];
  const current = catalog.resolve(name);
  if (state.active && state.active !== name) throw new Error("Active preset changed on disk. Run /preset apply first.");
  if (state.mode && state.mode !== current.mode) throw new Error("MCP mode changed. Run /preset apply first.");
  catalog.syncPackages(name, settings.packages ?? []);
  const unset = new Set(preset.unset ?? []);
  for (const key of new Set([...Object.keys(current.overrides), ...current.unset])) {
    if (key === "extensions" && current.mode === "disabled") continue;
    if (own(settings, key)) {
      if (!equal(settings[key], current.overrides[key])) {
        Object.defineProperty(preset, key, { value: settings[key], enumerable: true, configurable: true, writable: true });
      }
      unset.delete(key);
    } else {
      delete preset[key];
      unset.add(key);
    }
  }
  if (unset.size) preset.unset = [...unset];
  else delete preset.unset;
  if (current.mode === "custom" && !equal(current.custom, mcp)) {
    preset.mcpMode = "custom";
    preset.mcp = mcp ?? emptyMcp();
  } else if (current.mode === "shared" && cfg.sharedMcp !== undefined) {
    cfg.sharedMcp = mcp ?? emptyMcp();
  }
}

export function diff(data, name) {
  const { settings, mcp, catalog } = data;
  const next = plan(data, name);
  const live = new Map((settings.packages ?? []).map((e) => [catalog.key(e), e]));
  const lines = [];
  for (const entry of next.settings.packages) {
    const id = catalog.key(entry);
    const previous = live.get(id);
    if (!previous) lines.push("+ " + sourceOf(entry));
    else if (!equal(previous, entry)) lines.push("~ " + sourceOf(previous) + " -> " + sourceOf(entry) + " (source or filters)");
    live.delete(id);
  }
  for (const old of live.values()) lines.push("- " + sourceOf(old));
  if (!lines.length && !equal(settings.packages ?? [], next.settings.packages)) lines.push("~ package order or duplicates");
  const fields = new Set([...Object.keys(settings), ...Object.keys(next.settings)]);
  for (const key of fields) {
    if (key !== "packages" && !equal(settings[key], next.settings[key])) lines.push("~ setting " + key);
  }
  if (!equal(mcp, next.mcp)) lines.push("~ MCP (" + next.target.mode + ")");
  return "Disk -> " + name + "\n" + (lines.join("\n") || "No differences.");
}
