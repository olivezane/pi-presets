import { isDeepStrictEqual as equal } from "node:util";
import { choice, instructions, projectPrefix, readProject } from "./choices.mjs";
import { messageOf, own, thinkingLevels } from "./model.mjs";

const entryType = "pi-presets:session";
// Pi invalidates the old extension instance before binding the new one. Pass only
// plain data across that boundary, scoped to this commit and this session.
const pending = globalThis[Symbol.for("pi-presets.pending")] ??= new Map();

function snapshot(pi, ctx) {
  const model = ctx.model && { provider: ctx.model.provider, id: ctx.model.id };
  return { model, level: pi.getThinkingLevel(), tools: pi.getActiveTools() };
}

function history(ctx) {
  return ctx.sessionManager.getBranch().findLast((entry) =>
    entry.type === "custom" && entry.customType === entryType)?.data;
}

function cliOverrides(argv) {
  const args = argv.slice(2);
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  const has = (...keys) => flags.some((v) => keys.includes(v.split("=")[0]));
  const model = flags.findIndex((v) => /^--model(=|$)/.test(v));
  const pattern = model < 0 ? "" : flags[model].split("=")[1] ?? flags[model + 1] ?? "";
  return {
    model: has("--provider", "--model", "--models"),
    level: has("--thinking") || thinkingLevels.some((level) => pattern.endsWith(":" + level)),
    tools: has("--tools", "-t", "--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--exclude-tools", "-xt"),
  };
}

function settingsFor(data, name) {
  const { overrides, session } = choice(data, name);
  const { defaultModel: id, defaultProvider: provider, defaultThinkingLevel: level } = overrides;
  if (level !== undefined && !thinkingLevels.includes(level)) throw new Error("Invalid defaultThinkingLevel in " + name);
  for (const value of [id, provider]) {
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error("Invalid model in " + name);
  }
  return { id, provider, level, tools: session.tools, prompt: instructions(data, name, session) };
}

export function createSession(pi, { load, stale, configDir, argv = process.argv }) {
  let project, active, prompt, tools, missing;
  const flags = cliOverrides(argv);
  const warn = (ctx, message) => {
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.error("[pi-presets] " + message);
  };

  function status(ctx, stale = false) {
    const label = active && "preset:" + active.name + (active.local ? " · 会话" : "") + (stale ? " · 配置已变更" : "");
    ctx.ui.setStatus?.("pi-presets", label);
  }

  function remember(ctx, next) {
    active = next;
    if (!equal(history(ctx), active)) pi.appendEntry(entryType, active);
    status(ctx);
  }

  function applyTools(ctx) {
    if (!tools) return;
    const current = new Set(pi.getActiveTools());
    if (current.size === tools.length && tools.every((name) => current.has(name))) {
      missing = undefined;
      return;
    }
    const available = new Set(pi.getAllTools().filter((t) => t.exposure !== "hidden").map((t) => t.name));
    const requested = tools.filter((name) => available.has(name));
    if (!equal(current, new Set(requested))) pi.setActiveTools(requested);
    const actual = new Set(pi.getActiveTools());
    const unavailable = tools.filter((name) => !actual.has(name)).join(", ");
    if (unavailable && unavailable !== missing) warn(ctx, "Unavailable preset tools: " + unavailable);
    missing = unavailable;
  }

  async function activate(ctx, name, target, { before, base = {}, local = false, startup = false, restore = false }) {
    const saved = { ...base };
    const current = snapshot(pi, ctx);
    before ??= current;
    const provider = target.provider ?? base.model?.provider ?? before.model?.provider;
    const wanted = target.id ? { provider, id: target.id } : undefined;
    const next = wanted ?? base.model;
    // setModel can change thinking implicitly, including when --thinking was explicit.
    const level = startup && flags.level ? before.level : target.level ?? base.level;
    if (!restore) {
      if (wanted && before.model) saved.model ??= before.model;
      if (wanted || target.level !== undefined) saved.level ??= before.level;
      if (!wanted) delete saved.model;
      if (!wanted && !target.level) delete saved.level;
      if (next && !equal(next, current.model) && !(startup && flags.model)) {
        try {
          const model = ctx.modelRegistry.find(next.provider, next.id);
          if (!model || !await pi.setModel(model)) throw new Error("Model unavailable or missing credentials");
        } catch (error) {
          warn(ctx, next.provider + "/" + next.id + ": " + messageOf(error));
        }
      }
      if (level && level !== pi.getThinkingLevel()) {
        pi.setThinkingLevel(level);
        if (pi.getThinkingLevel() !== level) warn(ctx, "Thinking level adjusted to " + pi.getThinkingLevel());
      }
    }

    prompt = target.prompt;
    tools = undefined;
    missing = undefined;
    if (!flags.tools && target.tools) {
      saved.tools ??= before.tools;
      tools = [...new Set(target.tools)];
      applyTools(ctx);
    } else if (saved.tools && !flags.tools) {
      // Retain tools newly registered by packages during this reload.
      pi.setActiveTools([...new Set([...saved.tools, ...current.tools.filter((t) => !before.tools.includes(t))])]);
      delete saved.tools;
    }
    remember(ctx, { name, local, base: saved });
  }

  function prepare(data, name, ctx, settings) {
    const target = settingsFor(data, name);
    if (target.id) target.provider ??= settings.defaultProvider;
    return { name, target, before: snapshot(pi, ctx), base: active?.base, sessionId: ctx.sessionManager.getSessionId() };
  }

  async function start(event, ctx) {
    active = prompt = tools = missing = project = undefined;
    try {
      project = readProject(ctx, configDir);
    } catch (error) {
      warn(ctx, "Project presets unavailable: " + messageOf(error));
    }
    try {
      const data = load();
      const change = event.reason === "reload" && pending.get(data.revision);
      if (change && change.sessionId === ctx.sessionManager.getSessionId() && change.name === data.cfg.active) {
        await activate(ctx, change.name, change.target, change);
        return;
      }
      const prior = history(ctx);
      const flag = event.reason === "startup" ? pi.getFlag("preset") : undefined;
      const resume = prior && (prior.local || event.reason !== "reload" || prior.name === data.cfg.active);
      let name = flag || (resume && prior.name) || data.cfg.active;
      if (!name) return status(ctx);
      const available = name.startsWith(projectPrefix)
        ? project && own(project.catalog.cfg.presets, name.slice(projectPrefix.length))
        : own(data.cfg.presets, name);
      if (!available) {
        warn(ctx, "Unknown preset: " + name);
        name = data.cfg.active;
        if (!name) return status(ctx);
      }
      const explicit = flag === name;
      const local = explicit || name !== data.cfg.active || (prior?.name === name && prior.local);
      await activate(ctx, name, settingsFor(data, name), {
        local, startup: true, restore: !explicit, base: prior?.base,
      });
    } catch (error) {
      status(ctx);
      warn(ctx, "Preset unavailable: " + messageOf(error));
    }
  }

  pi.registerFlag("preset", { type: "string", description: "为当前会话指定预设（模型、思考、工具和指令）" });
  pi.on("session_start", start);
  pi.on("session_tree", (_event, ctx) => start({ reason: "tree" }, ctx));
  pi.on("before_agent_start", (event, ctx) => {
    status(ctx, stale());
    applyTools(ctx);
    if (!prompt) return;
    const options = event.systemPromptOptions;
    if (options?.sections && options.forceSystemPrompt === undefined) {
      options.sections.pi_presets = prompt;
    } else {
      return { systemPrompt: event.systemPrompt + "\n\n" + prompt };
    }
  });

  return {
    get project() { return project; },
    get name() { return active?.name; },
    prepare,
    async reload(revision, change, run) {
      pending.set(revision, change);
      try {
        await run();
      } finally {
        pending.delete(revision);
      }
    },
    async useProject(ctx, data, name) {
      await activate(ctx, name, settingsFor(data, name), { base: active?.base, local: true });
    },
    rename(ctx, from, name) {
      if (active?.name === from) remember(ctx, { ...active, name });
    },
  };
}
