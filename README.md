# pi-presets

在 Pi 里用 `/preset` 切换插件、模型默认设置和 MCP 配置。预设保存在 `~/.pi/agent/presets.json`。切换会改动用户级配置并重载当前会话。

## 快速上手

```bash
pi install git:github.com/olivezane/pi-presets
```

第一次使用时，切换器会把当前包列表当作 `default` 预设。通过用户级包安装的切换器会自动加入共享包，切换后仍然可以用 `/preset`。

在 Pi 里输入 `/preset`，按回车打开菜单。每个子命令旁都有中文说明。用 ↑ ↓ 选择，回车确认，Esc 取消。选中命令后，菜单会提示你选择预设、包或备份，需要输入名字或包来源时会显示输入框。

例如，要在切换前检查 `web` 预设，选 `diff`，再选 `web`。确认改动后，重新打开菜单，选 `use` 和 `web` 就能切换。

也可以直接输入完整命令。下面这组命令会新建预设、添加包、预览差异，再切换过去。

```text
/preset create web
/preset add web npm:pi-web-access
/preset diff web
/preset use web
/preset use default
```

输入 `/preset ` 后可以按英文前缀或中文关键词筛选子命令。例如，输入 `/preset 备份`，用 Tab 补全为对应的英文命令。也可以补全预设名和包来源。预设名和包来源按空白分词，不能含空格。

## 配置格式与同步

`presets.json` 只接受顶层字段 `"version": 2`，版本号必须是数字。首次保存时会自动创建带版本号的文件。已有文件缺少版本号或版本不受支持时，插件会报错并保留原文件，不会自动迁移。恢复备份时也会检查其中的预设格式。

- 手动改了 `presets.json`，想让这些改动生效，用 `/preset apply`。
- 用 `pi install`、`pi config` 或其他方式改了磁盘配置，想保留这些改动，用 `/preset sync`。它会更新当前预设的包、受管设置和专用 MCP 配置，再重新应用。
- 两边都改过时，先用 `/preset diff` 核对。两条命令的同步方向相反，不会自动合并冲突。
- 用 `/preset delete web` 删除预设。交互界面中，输入 `/preset remove web` 会列出可以从 `web` 移除的包，预设本身会保留。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/preset` | 打开子命令菜单。没有交互界面时显示帮助 |
| `/preset help` | 查看所有子命令的用法和中文说明 |
| `/preset list` | 列出包数、当前预设、默认预设及继承关系 |
| `/preset show [名字]` | 查看共享、继承和独有的包，以及覆盖项名称和 MCP 模式 |
| `/preset diff [名字]` | 预览从磁盘配置切到目标预设的变化。省略名字时比较当前预设 |
| `/preset apply` | 把当前预设写入磁盘并重载 |
| `/preset sync` | 把磁盘上的改动导入当前预设并重载 |
| `/preset use [名字]` | 切换预设。省略名字时从列表选择 |
| `/preset default [名字]` | 查看或设置退出时恢复的默认预设 |
| `/preset create <名字> [父预设]` | 新建预设，可继承父预设 |
| `/preset clone <原名> <新名>` | 复制生效后的配置，副本不再继承原预设 |
| `/preset rename <原名> <新名>` | 改名，同时更新当前、默认及子预设引用 |
| `/preset delete <名字>` | 交互确认后删除预设，保留历史备份 |
| `/preset add [名字] <source...>` | 给当前或指定预设加包。名字不存在时会创建 |
| `/preset remove [名字] <source...>` | 移除包，或在当前预设中排除继承的包 |
| `/preset shared` 或 `/preset shared list` | 查看共享包 |
| `/preset shared add\|remove <source...>` | 编辑共享包 |
| `/preset update [名字...\|*]` | 按预设更新包。省略名字或传 `*` 时更新全部 |
| `/preset backups` | 列出历史备份编号，最新的排在前面 |
| `/preset restore <编号>` | 交互确认后恢复一份备份，恢复前还会备份当前文件 |
| `/preset disable` | 交互确认后从用户包列表和预设中移除切换器，保留预设数据 |

菜单里的 `shared` 可以查看、添加或移除共享包。`update` 可以选一个预设或全部预设。从菜单执行 `sync` 或 `apply` 时会先确认写入方向。删除预设、恢复备份和停用插件也需要确认。

当前预设、默认预设和仍有子预设的父预设不能删除。可以先切换、修改默认项，或调整继承关系。

## 配置示例

```json
{
  "version": 2,
  "active": "default",
  "default": "default",
  "base": { "defaultThinkingLevel": "medium" },
  "shared": ["git:github.com/olivezane/pi-presets"],
  "sharedMcp": { "mcpServers": {} },
  "presets": {
    "default": { "packages": [] },
    "development": {
      "packages": ["npm:pi-web-access"],
      "defaultThinkingLevel": "high"
    },
    "frontend": {
      "extends": "development",
      "packages": ["./frontend-tools"],
      "mcpMode": "custom",
      "mcp": { "mcpServers": {} }
    },
    "writing": {
      "mcpMode": "disabled",
      "packages": []
    }
  }
}
```

### 设置和继承

`base` 存放各预设共用的顶层设置。先应用 `base`，再从父到子覆盖同名字段。对象值整项替换。预设内的 `extends`、`exclude`、`unset`、`mcpMode` 和 `mcp` 不写入 Pi 的设置。父预设不存在或出现循环时，切换器会报错并停止写入。

切换器只管理预设声明过的字段。离开一个预设时，上次被覆盖的设置会恢复，原先不存在的字段会撤销。其他设置保留磁盘上的值。首次应用预设时，即使磁盘上的值与预设相同，切换器也会记下原值。

上述设置控制 Pi 的配置文件。当前会话是否立即切换模型等运行状态，取决于 Pi 自身的重载行为。

### 包的优先级

共享包、父预设、子预设依次生效。同一个 npm 包按包名识别，Git 包按仓库识别，本地路径按相对于用户配置目录解析的绝对路径识别。后面的声明可以覆盖前面的版本和资源过滤规则。`/preset show` 会标出冲突，切换时也会提示。

例如，父预设用了 `npm:example@1.0.0`，可以给子预设执行 `/preset add frontend npm:example@2.0.0`。移除这个覆盖项后，父预设的版本会重新生效。直接移除继承来的包会把它记到子预设的 `exclude` 列表。同步时只保存与父预设和共享包的差异，缺失的受管设置会记在 `unset` 里。

父预设或共享包的改动影响到当前包列表时会重载。其他预设的独立改动只保存配置。`/preset update` 使用 Pi 包管理器和内存中的包列表，无需临时替换全局配置。固定版本的 npm 包不会自动升级。更新出错时停止，已更新的包会保留。

### MCP 模式

| `mcpMode` | 行为 |
| --- | --- |
| `shared` | 使用顶层 `sharedMcp`。如果没配置，离开共享模式前会记录现有的用户级 `mcp.json`，切回来时恢复 |
| `custom` | 用预设的 `mcp` 对象替换用户级 `mcp.json`。`mcp` 和 `"mcpMode": "custom"` 必须一起声明 |
| `disabled` | 清空用户级服务器列表，并在用户设置中加入 `-builtin:mcp`。离开时恢复之前的设置 |

没指定时继承父预设的模式，根预设默认使用 `shared`。从专用模式返回时，如果找不到之前的共享配置，会使用空服务器列表。项目级 `.pi/settings.json` 和 `.pi/mcp.json` 不会被改写。项目显式启用的内置扩展、命令行参数或其他扩展提供的服务仍可能生效。

## 多会话和恢复

Pi 的用户级设置由所有会话共用。切换只重载当前会话，其他会话可用 `/reload` 读取最新设置。只有最后应用配置的会话才能在退出时恢复默认预设。旧会话编辑前需要重载，也可以用 `/preset use <名字>` 主动接管。重载、新建、恢复和派生会话都不会触发退出恢复。

每次写入前，切换器会短暂持有 `presets.lock`，并核对文件是否在操作期间发生过变化。发现外部修改了上次应用的包、受管设置或专用 MCP 后，普通切换会暂停，退出也会跳过自动恢复。请先用 `/preset diff` 检查。其他程序不受这把锁约束，尽量避免同时编辑同一份文件。

以下文件都在 Pi 的用户配置目录中，默认为 `~/.pi/agent/`。

| 文件 | 用途 |
| --- | --- |
| `presets.json` | 可编辑的预设声明 |
| `settings.json`、`mcp.json` | Pi 实际读取的用户配置 |
| `presets-state.json` | 自动维护的会话归属、版本、设置原值和暂存的共享 MCP |
| `presets-backups/` | 每次配置写入前的独立快照，编号含 UTC 时间 |
| `presets.lock` | 写入期间记录进程号。如果进程异常退出后锁仍在，先确认对应进程已经结束 |

备份和状态文件可能包含私密配置，请妥善保管。备份不会自动过期。即使当前 JSON 文件损坏，也可以用 `/preset backups` 和 `/preset restore <编号>` 恢复。备份只覆盖配置文件，不会回退已安装的包版本。

单个文件通过临时文件和重命名写入。写入中断或 Pi 重载抛错时，切换器会尝试回滚。如果别的会话已写入新配置，会保留新版本并提示跳过回滚。Pi 只发出警告并跳过某个包时不会触发回滚。重载报错后若命令失去响应，请重启 Pi。

## 开发

在仓库根目录执行 `pi -e ./extensions/presets.ts` 可以试用本地版本。通过 `-e` 或项目配置临时加载时，切换器不会把自己加入用户级共享包。

```bash
node test/main.mjs
```

测试在独立的临时目录中调用实际命令和退出钩子，模拟 Pi 的界面、会话和更新接口。入口在 `extensions/presets.ts`，配置解析、文件写入和命令实现在 `src/`。
