import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

export const PRESETS_VERSION = 2;
export const sourceOf = (entry) => typeof entry === "string" ? entry : entry?.source;
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const own = (object, key) => Object.hasOwn(object, key);
export const messageOf = (error) => String(error?.message ?? error);

// Fallback for Pi releases that do not expose their package identity helper.
export function packageKey(source, dir) {
  if (source.startsWith("npm:")) return source.trim().replace(/([^:])@[^@]+$/, "$1");
  if (/^(git:|https?:\/\/|ssh:\/\/)/i.test(source)) {
    const repo = source.replace(/^git:(?!\/\/)/, "").replace(/^git@([^:]+):/, "$1/");
    const url = new URL(repo.includes("://") ? repo : "https://" + repo);
    return "git:" + url.hostname + url.pathname.split("@")[0].replace(/\/$/, "").replace(/\.git$/, "");
  }
  const path = resolve(dir, source.replace(/^~(?=[\\/]|$)/, homedir()));
  return "local:" + (process.platform === "win32" ? path.toLowerCase() : path);
}

export function validateName(name) {
  if (typeof name !== "string" || !name || /[<>:"/\\|?*\s\p{Cc}]/u.test(name) || name === "__proto__") {
    throw new Error("Invalid preset name " + JSON.stringify(name));
  }
}

function validatePackages(list, label) {
  if (list === undefined) return;
  if (!Array.isArray(list)) throw new Error(label + " must be an array.");
  for (const entry of list) {
    const source = sourceOf(entry);
    if (typeof source !== "string" || !source.trim()) throw new Error(label + " contains an invalid source.");
    if (typeof entry === "string") continue;
    if (entry.autoload !== undefined && typeof entry.autoload !== "boolean") throw new Error(label + " has invalid autoload.");
    for (const key of ["extensions", "skills", "prompts", "themes"]) {
      if (entry[key] !== undefined && (!Array.isArray(entry[key]) || entry[key].some((v) => typeof v !== "string"))) {
        throw new Error(label + " has invalid " + key + " filters.");
      }
    }
  }
}

export function validateSettings(settings) {
  if (!isObject(settings)) throw new Error("settings.json must contain an object.");
  validatePackages(settings.packages, "settings.json packages");
}

function validateMcp(value, label) {
  if (!isObject(value) || (value.mcpServers !== undefined && !isObject(value.mcpServers))) {
    throw new Error("Invalid MCP configuration in " + label);
  }
}

export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function validateSession(session, name) {
  if (session === undefined) return;
  const invalid = (key) => { throw new Error("Invalid session" + key + " in " + name); };
  if (!isObject(session)) invalid("");
  const text = (v) => typeof v === "string" && v.trim();
  for (const [key, value] of Object.entries(session)) {
    if (key === "tools" && Array.isArray(value) && value.every((v) => text(v) && !/\s/.test(v))) continue;
    if (key === "instructions" && text(value)) continue;
    if (key === "instructionsFile" && [value].flat().every(text)) continue;
    invalid("." + key);
  }
}

function mergeSession(base, layer) {
  const result = { ...base, ...layer };
  if (base.instructions && layer.instructions) result.instructions = base.instructions + "\n\n" + layer.instructions;
  if (base.instructionsFile && layer.instructionsFile) {
    result.instructionsFile = [base.instructionsFile, layer.instructionsFile].flat();
  }
  return result;
}

function validateConfig(cfg) {
  if (cfg?.version !== PRESETS_VERSION) {
    throw new Error(`Unsupported presets.json format. Expected "version": ${PRESETS_VERSION}. See the README for the current format.`);
  }
  if (!isObject(cfg.presets)) throw new Error("presets.json needs a presets object.");
  if (cfg.base !== undefined && (!isObject(cfg.base) || own(cfg.base, "packages") || own(cfg.base, "mcp"))) {
    throw new Error("base must be a settings object. Use shared and sharedMcp for packages and MCP.");
  }
  validateSession(cfg.base?.session, "base");
  validatePackages(cfg.shared, "presets.json shared");
  if (cfg.sharedMcp !== undefined) validateMcp(cfg.sharedMcp, "sharedMcp");
  for (const key of ["active", "default"]) {
    if (cfg[key] != null && (typeof cfg[key] !== "string" || !own(cfg.presets, cfg[key]))) {
      throw new Error("Unknown " + key + " preset in presets.json.");
    }
  }
  for (const [name, p] of Object.entries(cfg.presets)) {
    validateName(name);
    if (!isObject(p)) throw new Error("Invalid preset " + name);
    validateSession(p.session, name);
    validatePackages(p.packages, 'Preset "' + name + '" packages');
    if (p.extends !== undefined && (typeof p.extends !== "string" || !own(cfg.presets, p.extends))) {
      throw new Error("Unknown parent of preset " + name);
    }
    if (p.exclude !== undefined && (!Array.isArray(p.exclude) || p.exclude.some((s) => typeof s !== "string" || !s.trim()))) {
      throw new Error("Invalid exclude list in " + name);
    }
    if (p.unset !== undefined && (!Array.isArray(p.unset) || p.unset.some((k) => typeof k !== "string" || k === "packages" || k === "session"))) {
      throw new Error("Invalid unset list in " + name);
    }
    if (p.mcp !== undefined) validateMcp(p.mcp, name);
    if (p.mcpMode !== undefined && !["shared", "custom", "disabled"].includes(p.mcpMode)) {
      throw new Error("Unknown mcpMode in " + name);
    }
    if (p.mcpMode === "custom" && !p.mcp) throw new Error("Custom MCP requires mcp in " + name);
    if (p.mcp !== undefined && p.mcpMode !== "custom") throw new Error('mcp requires mcpMode "custom" in ' + name);
  }
}

// A preset owns only its declarations. Resolution never flattens a child into presets.json.
export class Catalog {
  constructor(cfg, settings, key, self) {
    validateSettings(settings);
    validateConfig(cfg);
    this.cfg = cfg;
    this.key = (entry) => key(sourceOf(entry));
    this.self = self;
    if (self?.path && Array.isArray(settings.extensions)) {
      const extension = settings.extensions.find((s) => typeof s === "string" && !s.startsWith("-") &&
        key(s.replace(/^\+/, "")) === key(self.path));
      if (extension) this.self = { extension };
    }
    this.selfKey = self?.source && key(self.source);
    this.pin(settings);
    for (const name of Object.keys(cfg.presets)) this.chain(name);
  }

  pin(settings) {
    if (!this.selfKey) return;
    const cfg = this.cfg;
    const matches = (item) => this.key(item) === this.selfKey;
    const entry = settings.packages?.find(matches) ?? cfg.shared?.find(matches) ?? this.self.source;
    cfg.shared = [...(cfg.shared ?? []).filter((item) => !matches(item)), entry];
    for (const p of Object.values(cfg.presets)) {
      if (p.packages?.some(matches)) p.packages = p.packages.filter((item) => !matches(item));
      if (p.exclude?.some(matches)) p.exclude = p.exclude.filter((item) => !matches(item));
    }
  }

  chain(name) {
    const chain = [];
    const visited = new Set();
    while (name !== undefined) {
      if (!own(this.cfg.presets, name)) throw new Error('Unknown preset "' + name + '".');
      if (visited.has(name)) throw new Error("Preset inheritance cycle: " + [...visited, name].join(" -> "));
      visited.add(name);
      chain.unshift(name);
      name = this.cfg.presets[name].extends;
    }
    return chain;
  }

  resolve(name, { includeBaseSession = true } = {}) {
    const layers = this.chain(name);
    const packages = new Map();
    const origins = new Map();
    const conflicts = new Set();
    const put = (entry, origin) => {
      const id = this.key(entry);
      if (packages.has(id)) {
        if (equal(packages.get(id), entry)) return;
        conflicts.add(id);
      }
      packages.set(id, entry);
      origins.set(id, origin);
    };
    for (const entry of this.cfg.shared ?? []) put(entry, null);
    let { session = {}, ...overrides } = this.cfg.base ?? {};
    if (!includeBaseSession) session = {};
    const unset = new Set();
    let mode = "shared";
    let custom;
    for (const layer of layers) {
      const { extends: _parent, exclude, packages: entries, unset: omitted, mcp, mcpMode,
        session: behavior, ...fields } = this.cfg.presets[layer];
      if (behavior) session = mergeSession(session, behavior);
      for (const source of exclude ?? []) {
        const id = this.key(source);
        packages.delete(id);
        origins.delete(id);
      }
      for (const entry of entries ?? []) put(entry, layer);
      for (const key of omitted ?? []) {
        delete overrides[key];
        unset.add(key);
      }
      for (const key of Object.keys(fields)) unset.delete(key);
      overrides = { ...overrides, ...fields };
      if (mcpMode !== undefined) {
        mode = mcpMode;
        custom = mcp;
      }
    }
    return { packages: [...packages.values()], origins, conflicts, overrides, unset, mode, custom, session };
  }

  // Recreate just the local differences against the parent and shared packages.
  syncPackages(name, live) {
    const p = this.cfg.presets[name];
    const inherited = this.resolve(p.extends).packages;
    const parents = new Map(inherited.map((item) => [this.key(item), item]));
    const entries = new Map(live.map((item) => [this.key(item), item]));
    p.packages = [...entries.values()].filter((item) => {
      const id = this.key(item);
      return id !== this.selfKey && !equal(item, parents.get(id));
    });
    const excluded = inherited.filter((item) => this.key(item) !== this.selfKey && !entries.has(this.key(item)));
    if (excluded.length) p.exclude = excluded.map(sourceOf);
    else delete p.exclude;
  }
}
