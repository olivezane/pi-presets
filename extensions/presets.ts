import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, DefaultPackageManager, getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { selectPreset } from "../src/selector.ts";
import { registerPresets } from "../src/commands.mjs";

export default function (pi: ExtensionAPI) {
  const dir = getAgentDir();
  const manager = (settings) => new DefaultPackageManager({
    cwd: dir,
    agentDir: dir,
    commandOutput: "capture",
    settingsManager: SettingsManager.inMemory(settings),
  });

  // Follow Pi's package identity rules where available. Catalog has a fallback
  // for versions that don't expose the same internal helper.
  const packages = manager({});
  const getIdentity = Reflect.get(packages, "getPackageIdentity");
  const file = realpathSync(fileURLToPath(import.meta.url));
  registerPresets(pi, {
    dir,
    selector: selectPreset,
    configDir: CONFIG_DIR_NAME,
    identity: typeof getIdentity === "function" ? (source: string) => getIdentity.call(packages, source, "user") : undefined,
    update: (settings) => manager(settings).update(),
    self: () => {
      const command = pi.getCommands().find(({ name, sourceInfo }) => {
        if (name.split(":")[0] !== "preset" || sourceInfo.scope !== "user") return false;
        try {
          return realpathSync(sourceInfo.path) === file;
        } catch {
          return false;
        }
      });
      const info = command?.sourceInfo;
      if (info?.origin === "package") return { source: info.source };
      if (info?.origin === "top-level") return { path: info.path };
      return undefined;
    },
  });
}
