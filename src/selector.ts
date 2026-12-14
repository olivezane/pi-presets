import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import { choices, preview, summary } from "./choices.mjs";

export function selectPreset(ui: ExtensionContext["ui"], data: Parameters<typeof choices>[0], active?: string) {
  const items = choices(data).map((name: string) => ({
    value: name,
    label: name === active ? "● " + name : name,
    description: summary(data, name),
  }));
  return ui.custom<string | undefined>((tui, theme, keys, done) => {
    const accent = (s: string) => theme.fg("accent", s);
    const dim = (s: string) => theme.fg("dim", s);
    const list = new SelectList(items, Math.min(items.length, 9), {
      selectedPrefix: accent, selectedText: accent, scrollInfo: dim, noMatch: dim,
      description: (s) => theme.fg("muted", s),
    }, { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 26 });
    list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === active)));
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);
    let lines: string[] | undefined;
    let offset = 0;
    const page = 9;
    return {
      capturesViewportInput: true,
      invalidate() { list.invalidate(); },
      render(width) {
        const fit = (s: string) => truncateToWidth(s, width);
        const title = lines ? "预览差异  " + (offset + 1) + "–" + Math.min(offset + page, lines.length) + " / " + lines.length : "切换预设  ● 当前会话";
        const hint = lines ? "↑↓ 滚动 · Tab / Esc 返回列表" : "↑↓ 选择 · Tab 预览差异 · Enter 切换 · Esc 取消";
        const body = lines ? lines.slice(offset, offset + page).map(fit) : list.render(width);
        return [accent(theme.bold(fit(title))), ...body, dim(fit(hint))];
      },
      handleInput(key) {
        if (keys.matches(key, "tui.input.tab") || (lines && keys.matches(key, "tui.select.cancel"))) {
          if (lines) lines = undefined;
          else {
            const item = list.getSelectedItem();
            if (item) {
              try {
                lines = preview(data, item.value).split("\n");
              } catch (error) {
                lines = [String(error)];
              }
              offset = 0;
            }
          }
        } else if (lines) {
          if (keys.matches(key, "tui.select.down")) offset++;
          if (keys.matches(key, "tui.select.up")) offset--;
          if (keys.matches(key, "tui.select.pageDown")) offset += page;
          if (keys.matches(key, "tui.select.pageUp")) offset -= page;
          offset = Math.max(0, Math.min(offset, lines.length - page));
        } else list.handleInput(key);
        tui.requestRender();
      },
    };
  });
}
