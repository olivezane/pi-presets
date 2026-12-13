import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, messageOf, own, PRESETS_VERSION } from "./model.mjs";

const names = { settings: "settings.json", mcp: "mcp.json", cfg: "presets.json", state: "presets-state.json" };
const keys = Object.keys(names);
const backupId = /^\d{8}T\d{9}Z-[a-f0-9]{12}$/;

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function parse(text, label) {
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(label + " is not valid JSON.");
  }
  if (!isObject(value)) throw new Error(label + " must contain a JSON object.");
  return value;
}

function atomic(file, text) {
  if (text === null) {
    rmSync(file, { force: true });
    return;
  }
  // Never reuse a .tmp path a different session or application may own.
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function decode(raw) {
  const settings = raw.settings === null ? {} : parse(raw.settings, names.settings);
  const cfg = raw.cfg === null
    ? { version: PRESETS_VERSION, active: "default", presets: { default: { packages: settings.packages ?? [] } } }
    : parse(raw.cfg, names.cfg);
  const state = raw.state === null ? {} : parse(raw.state, names.state);
  const mcp = raw.mcp === null ? undefined : parse(raw.mcp, names.mcp);
  if (raw.state !== null && (state.version !== 1 || typeof state.revision !== "string")) {
    throw new Error("Unknown or invalid presets-state.json format.");
  }
  if (state.managed !== undefined && (!Array.isArray(state.managed) ||
      state.managed.some((k) => typeof k !== "string" || k === "packages") || !isObject(state.previous) ||
      Object.keys(state.previous).some((k) => !state.managed.includes(k)))) {
    throw new Error("Invalid managed settings in presets-state.json.");
  }
  if (state.mode && !["shared", "custom", "disabled"].includes(state.mode)) throw new Error("Invalid saved MCP mode.");
  if (state.sharedMcp !== undefined && !isObject(state.sharedMcp)) throw new Error("Invalid saved shared MCP.");
  if (mcp?.mcpServers !== undefined && !isObject(mcp.mcpServers)) throw new Error("Invalid mcpServers in mcp.json.");
  return { raw, cfg, settings, state, mcp };
}

export function createStore(dir) {
  const files = Object.fromEntries(keys.map((k) => [k, join(dir, names[k])]));
  const lock = join(dir, "presets.lock");
  const history = join(dir, "presets-backups");
  const snapshot = () => Object.fromEntries(keys.map((k) => [k, read(files[k])]));
  const load = () => decode(snapshot());
  const revision = () => {
    const text = read(files.state);
    return text === null ? null : parse(text, names.state).revision;
  };

  // Hold the lock only for the compare-and-write section, never over a dialog or reload.
  function locked(fn) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error("Presets are locked. Retry shortly. If Pi crashed, check " + lock + " for the owning PID.");
    }
    try {
      return fn();
    } finally {
      rmSync(lock);
    }
  }

  function check(raw) {
    for (const key of keys) {
      if (read(files[key]) !== raw[key]) {
        throw new Error(names[key] + " changed in another session. Run /reload and review /preset diff.");
      }
    }
  }

  function backup(raw) {
    mkdirSync(history, { recursive: true, mode: 0o700 });
    const id = new Date().toISOString().replace(/[-:.]/g, "") + "-" + randomUUID().slice(-12);
    const file = join(history, id + ".json");
    writeFileSync(file, JSON.stringify({ version: 1, raw }) + "\n", { flag: "wx", mode: 0o600 });
  }

  function listBackups() {
    if (!existsSync(history)) return [];
    return readdirSync(history).filter((file) => file.endsWith(".json") && backupId.test(file.slice(0, -5)))
      .map((file) => file.slice(0, -5)).sort().reverse();
  }

  function readBackup(id) {
    if (!backupId.test(id)) throw new Error("Use /preset backups to find a backup ID.");
    const text = read(join(history, id + ".json"));
    if (text === null) throw new Error("Unknown backup " + id);
    const { version, raw } = parse(text, "Backup");
    if (version !== 1 || !isObject(raw) || keys.some((k) => !own(raw, k) || (raw[k] !== null && typeof raw[k] !== "string"))) {
      throw new Error("Invalid preset backup.");
    }
    return decode(raw);
  }

  // Return a compensating write for reload failures. A newer revision wins even
  // if another instance managed to write between this commit and its reload.
  function commit(raw, changes) {
    const after = { ...raw };
    const written = [];
    function undo() {
      const failures = [];
      for (const key of written.slice().reverse()) {
        try {
          atomic(files[key], raw[key]);
        } catch (error) {
          failures.push(names[key] + " " + messageOf(error));
        }
      }
      return failures.length ? "Rollback incomplete: " + failures.join(", ") : "Previous configuration restored.";
    }

    locked(() => {
      check(raw);
      backup(raw);
      try {
        for (const key of keys) {
          if (!own(changes, key)) continue;
          const text = changes[key] === null ? null : JSON.stringify(changes[key], null, 2) + "\n";
          if (text === raw[key]) continue;
          atomic(files[key], text);
          written.push(key);
          after[key] = text;
        }
      } catch (error) {
        throw new Error(messageOf(error) + " " + undo());
      }
    });
    return () => {
      try {
        return locked(() => {
          check(after);
          return undo();
        });
      } catch (error) {
        return "Rollback skipped: " + messageOf(error);
      }
    };
  }
  return { load, snapshot, revision, commit, listBackups, readBackup };
}
