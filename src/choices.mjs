import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Catalog, isObject } from "./model.mjs";
import { names, requireName, sessionDetails } from "./actions.mjs";
import { diff } from "./runtime.mjs";

export const projectPrefix = "project:";

// Keep project declarations out of the writable global catalog, including sync and backups.
export function readProject(ctx, configDir) {
  if (!ctx.isProjectTrusted?.()) return;
  const dir = join(ctx.cwd, configDir);
  const file = join(dir, "presets.json");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  let cfg;
  try {
    cfg = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(file + " is not valid JSON.");
  }
  const allowed = ["session", "defaultProvider", "defaultModel", "defaultThinkingLevel"];
  const check = (value, keys) => {
    if (!isObject(value) || Object.keys(value).some((key) => !keys.includes(key))) {
      throw new Error(file + " only supports session presets.");
    }
  };
  check(cfg, ["version", "base", "presets"]);
  if (cfg.base !== undefined) check(cfg.base, allowed);
  const catalog = new Catalog(cfg, {}, (s) => s);
  for (const preset of Object.values(cfg.presets)) check(preset, [...allowed, "extends"]);
  return { catalog, dir };
}

export function choices(data) {
  const local = data.project ? names(data.project.catalog.cfg).map((name) => projectPrefix + name) : [];
  return [...names(data.cfg), ...local];
}

export function choice(data, name) {
  if (!name.startsWith(projectPrefix)) return data.catalog.resolve(requireName(data.cfg, name));
  if (!data.project) throw new Error("Project preset unavailable. Check project trust and .pi/presets.json.");
  const { catalog } = data.project;
  return catalog.resolve(requireName(catalog.cfg, name.slice(projectPrefix.length)));
}

export function instructions(data, name, session) {
  const local = name.startsWith(projectPrefix);
  const dir = local ? data.project.dir : data.dir;
  const parts = [session.instructions];
  for (const file of [session.instructionsFile ?? []].flat()) {
    const path = realpathSync(resolve(dir, file));
    if (local) {
      const rel = relative(realpathSync(dir), path);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
        throw new Error("Project instruction files must stay inside " + dir);
      }
    }
    parts.push(readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim());
  }
  return parts.filter(Boolean).join("\n\n");
}

export function summary(data, name) {
  const { cfg } = data;
  const { overrides, mode, packages, session } = choice(data, name);
  const parts = [];
  if (name === cfg.active) parts.push("全局当前");
  if (name === (cfg.default ?? "default")) parts.push("默认");
  if (name.startsWith(projectPrefix)) parts.push("仅当前会话");
  else {
    parts.push(packages.length + " 个包");
    if (cfg.presets[name].extends) parts.push("继承 " + cfg.presets[name].extends);
    parts.push("MCP " + { shared: "共享", custom: "专用", disabled: "禁用" }[mode]);
  }
  parts.push(overrides.defaultModel, overrides.defaultThinkingLevel);
  if (session.tools) parts.push(session.tools.length + " 个工具");
  if (session.instructions || session.instructionsFile) parts.push("专属指令");
  return parts.filter(Boolean).join(" · ");
}

export function preview(data, name) {
  const { overrides, session } = choice(data, name);
  const local = name.startsWith(projectPrefix);
  const lines = [local ? name + " · " + summary(data, name) : diff(data, name)];
  const details = sessionDetails(session);
  if (overrides.defaultModel) {
    const model = [overrides.defaultProvider, overrides.defaultModel].filter(Boolean).join("/");
    details.unshift("Model: " + model);
  }
  if (overrides.defaultThinkingLevel) details.push("Thinking: " + overrides.defaultThinkingLevel);
  if (details.length) lines.push("Session -> " + name, ...details);
  else if (data.cfg.active && sessionDetails(data.catalog.resolve(data.cfg.active).session).length) {
    lines.push("Session -> defaults");
  }
  return lines.join("\n");
}
