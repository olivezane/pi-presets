import { deletionBlock, names, requireName } from "./actions.mjs";
import { choices } from "./choices.mjs";
import { sourceOf, validateName } from "./model.mjs";

// The menu, help and argument completions share the same command descriptions.
const commands = [
  ["use", "[name]", "切换预设"],
  ["list", "", "列出预设和包数量"],
  ["show", "[name]", "查看预设的包和设置"],
  ["diff", "[name]", "预览切换后会有哪些变化"],
  ["add", "[name] <source...>", "给预设添加包"],
  ["remove", "[name] <source...>", "从预设移除包"],
  ["shared", "[add|remove <source...>]", "查看或修改共享包"],
  ["update", "[name...|*]", "更新一个或全部预设的包"],
  ["default", "[name]", "查看或设置默认预设（退出时恢复）"],
  ["create", "<name> [parent]", "新建预设，可继承已有预设"],
  ["clone", "<name> <copy>", "复制为独立预设"],
  ["rename", "<name> <new>", "重命名预设"],
  ["sync", "", "将磁盘改动同步到当前预设"],
  ["apply", "", "应用当前预设并重载 Pi"],
  ["backups", "", "查看历史备份"],
  ["restore", "<backup-id>", "从备份恢复配置"],
  ["delete", "<name>", "删除预设"],
  ["disable", "", "停用 pi-presets"],
  ["help", "", "查看所有命令的用法"],
];
const sharedCommands = [
  ["list", "", "查看共享包"],
  ["add", "<source...>", "添加共享包"],
  ["remove", "<source...>", "移除共享包"],
];

export const isAction = (action) => commands.some(([name]) => name === action);

export const help = commands.map(([name, args, description]) =>
  ("/preset " + name + (args ? " " + args : "")).padEnd(40) + description).join("\n");

export function actionCompletions(fragment, shared = false) {
  const options = shared ? sharedCommands : commands;
  const matches = options.filter(([name, , description]) =>
    name.startsWith(fragment) || (/\p{Script=Han}/u.test(fragment) && description.includes(fragment)));
  return matches.length ? matches.map(([label, args, description]) => ({
    label,
    value: shared ? "shared " + label : label,
    description: args ? description + "  " + args : description,
  })) : null;
}

export async function chooseAction(ui, shared = false) {
  const items = shared ? sharedCommands : commands;
  const labels = items.map(([name, , description]) => name.padEnd(9) + description);
  const chosen = await ui.select(shared ? "/preset shared  管理共享包" : "/preset  选择操作", labels);
  return items[labels.indexOf(chosen)]?.[0];
}

async function pick(ui, title, options, emptyMessage) {
  if (!options.length) {
    ui.notify(emptyMessage, "info");
    return;
  }
  const selected = await ui.select(title, options);
  return options.includes(selected) ? selected : undefined;
}

export function chooseBackup(ui, ids) {
  return pick(ui, "选择要恢复的备份（最新的在前）", ids, "还没有可恢复的备份。");
}

async function inputSources(ui, title) {
  const value = await ui.input(title + "（多个来源用空格分隔）", "npm:pi-web-access  git:github.com/user/repo  ./local.ts");
  return value?.trim() ? value.trim().split(/\s+/) : undefined;
}

async function packageArgs(ui, data, op, target) {
  const { cfg, catalog } = data;
  const shared = target === undefined;
  const prefix = shared ? [op] : [target];
  const sources = (entries) => entries.filter((entry) => catalog.key(entry) !== catalog.selfKey).map(sourceOf);
  if (op === "remove") {
    const entries = shared ? cfg.shared ?? [] : catalog.resolve(target).packages;
    const title = shared ? "移除共享包（影响所有预设）" : `从 ${target} 移除包（继承的包只在此预设中排除）`;
    const chosen = await pick(ui, title, sources(entries), "没有可移除的包。切换器本身受保护。");
    return chosen && [...prefix, chosen];
  }
  if (shared && cfg.active) {
    const local = sources(cfg.presets[cfg.active].packages ?? []);
    if (local.length) {
      const manual = "手动输入包来源…";
      const chosen = await ui.select(`将 ${cfg.active} 中的包设为共享`, [manual, ...local]);
      if (!chosen) return;
      if (local.includes(chosen)) return [...prefix, chosen];
      if (chosen !== manual) return;
    }
  }
  const input = await inputSources(ui, shared ? "添加共享包" : `给 ${target} 添加包`);
  return input && [...prefix, ...input];
}

// Return argument tokens to the normal command handler. An undefined result
// cancels the entire operation, even when the remaining arguments are optional.
export async function promptArgs(ui, data, action, args, fromMenu, select) {
  const { cfg } = data;
  const all = names(cfg);
  const context = `当前 ${cfg.active ?? "无"} · 默认 ${cfg.default ?? "default"}`;
  const options = ["use", "show", "diff"].includes(action) ? choices(data) : all;
  const preset = (title) => pick(ui, title + "  " + context, options, "还没有预设，请先用 /preset create 新建。");
  const [first] = args;
  if (action === "use" && !first) {
    const chosen = select && options.length ? await select() : await preset("切换预设");
    return chosen && [chosen];
  }
  if (fromMenu && ["show", "diff", "default"].includes(action)) {
    const title = { show: "查看预设", diff: "预览配置变化", default: "设置默认预设" }[action];
    const chosen = await preset(title);
    return chosen && [chosen];
  }
  if (fromMenu && action === "update") {
    const every = "全部预设 (*)";
    const chosen = await pick(ui, "选择要更新的预设", all.length ? [...all, every] : [], "还没有可更新的预设。");
    return chosen && [chosen === every ? "*" : chosen];
  }
  if (fromMenu && (action === "sync" || action === "apply") && cfg.active) {
    const title = action === "sync" ? `将磁盘上的改动导入 ${cfg.active}？` : `将 ${cfg.active} 写入磁盘？`;
    if (!await ui.confirm(title, "保存后会重载 Pi。可先用 /preset diff 查看差异。")) return;
  }
  if (action === "create" && !first) {
    const name = (await ui.input("新预设的名字", "例如 frontend"))?.trim();
    if (!name) return;
    validateName(name);
    if (!all.length) return [name];
    const independent = "不继承（独立预设）";
    const parent = await pick(ui, `为 ${name} 选择父预设`, [independent, ...all]);
    return parent && (parent === independent ? [name] : [name, parent]);
  }
  if (["clone", "rename"].includes(action) && args.length < 2) {
    const target = first ? requireName(cfg, first) : await preset(action === "clone" ? "复制预设" : "重命名预设");
    if (!target) return;
    const name = (await ui.input(action === "clone" ? `为 ${target} 的副本命名` : `为 ${target} 输入新名字`))?.trim();
    return name ? [target, name] : undefined;
  }
  if (action === "delete" && !first) {
    const target = await pick(ui, "选择要删除的预设", all.filter((name) => !deletionBlock(cfg, name)),
      "没有可删除的预设。当前预设、默认预设和仍有子预设的父预设都会保留。");
    return target && [target];
  }
  if (action === "shared" && (fromMenu || (args.length === 1 && ["add", "remove"].includes(first)))) {
    const op = first ?? await chooseAction(ui, true);
    if (!op) return;
    return op === "list" ? [op] : packageArgs(ui, data, op);
  }
  if (["add", "remove"].includes(action) && (!first || (args.length === 1 && all.includes(first)))) {
    const target = first ?? await preset(action === "add" ? "给哪个预设添加包" : "从哪个预设移除包");
    return target && packageArgs(ui, data, action, target);
  }
  return args;
}
