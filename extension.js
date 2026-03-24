const vscode = require("vscode");
const path = require("path");
const cp = require("child_process");
const http = require("http");

const STATE_THEME_FOLDER = "tebexRender.themeFolder";
const STATE_DEBUG = "tebexRender.debugEnabled";

function nowStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(body || "{}"));
          } catch {
            resolve({});
          }
          return;
        }
        reject(new Error(`HTTP ${res.statusCode || 0}: ${body || "Request failed"}`));
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function killTree(proc) {
  if (!proc || typeof proc.pid !== "number") return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = cp.spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true });
      killer.on("exit", () => resolve());
      killer.on("error", () => resolve());
    });
  }
  return new Promise((resolve) => {
    try {
      proc.kill("SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve();
    }, 700);
  });
}

function activate(context) {
  const output = vscode.window.createOutputChannel("Tebex Render");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.text = "Tebex Render: Stopped";
  status.show();

  let serverProc = null;
  let watcher = null;
  let reloadTimer = null;

  const log = (level, msg) => {
    output.appendLine(`[${nowStamp()}] ${level} ${msg}`);
  };

  const readPortSetting = () => {
    const cfg = vscode.workspace.getConfiguration("tebexRender");
    const port = Number(cfg.get("port", 3002));
    return Number.isFinite(port) && port > 0 ? port : 3002;
  };

  const pickThemeFolder = async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Select theme folder"
    });
    if (!picked || !picked[0]) return null;
    return picked[0].fsPath;
  };

  const ensureThemeFolder = async () => {
    const stored = context.globalState.get(STATE_THEME_FOLDER, "");
    if (stored && typeof stored === "string") return stored;
    const picked = await pickThemeFolder();
    if (!picked) return null;
    await context.globalState.update(STATE_THEME_FOLDER, picked);
    return picked;
  };

  const getDebugEnabled = () => !!context.globalState.get(STATE_DEBUG, false);
  const setDebugEnabled = (enabled) => context.globalState.update(STATE_DEBUG, !!enabled);

  const clearWatcher = () => {
    if (watcher) {
      watcher.dispose();
      watcher = null;
    }
  };

  const stopServer = async () => {
    if (!serverProc) return;
    const proc = serverProc;
    serverProc = null;
    clearWatcher();
    log("[INFO]", "Stopping server...");
    await killTree(proc);
    status.text = "Tebex Render: Stopped";
  };

  const startWatcher = (themeFolder, port) => {
    clearWatcher();
    try {
      const pattern = new vscode.RelativePattern(vscode.Uri.file(themeFolder), "**/*");
      watcher = vscode.workspace.createFileSystemWatcher(pattern, false, false, false);
    } catch (e) {
      log("[WARN]", `File watcher could not start: ${String(e && e.message ? e.message : e)}`);
      return;
    }

    const scheduleReload = () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(async () => {
        reloadTimer = null;
        try {
          await httpGetJson(`http://localhost:${port}/__reload`);
          log("[INFO]", "Hot reload: templates reloaded");
        } catch (e) {
          log("[WARN]", `Hot reload failed (${String(e && e.message ? e.message : e)}). Restarting server...`);
          await restartServer();
        }
      }, 250);
    };

    watcher.onDidChange(scheduleReload);
    watcher.onDidCreate(scheduleReload);
    watcher.onDidDelete(scheduleReload);
  };

  const startServer = async () => {
    if (serverProc) {
      vscode.window.showInformationMessage("Tebex Render server is already running.");
      return;
    }

    const port = readPortSetting();
    const themeFolder = await ensureThemeFolder();
    if (!themeFolder) {
      vscode.window.showWarningMessage("No theme folder selected.");
      return;
    }

    const debug = getDebugEnabled();
    const projectRoot = context.extensionPath;
    const serverPath = path.join(projectRoot, "server.js");

    output.show(true);
    log("[INFO]", `Starting server on port ${port}`);
    log("[INFO]", `Theme folder: ${themeFolder}`);
    log("[INFO]", `Debug logging: ${debug ? "on" : "off"}`);

    const env = {
      ...process.env,
      PORT: String(port),
      TEBEX_RENDER_THEME_ROOT: themeFolder,
      TEBEX_RENDER_DEBUG: debug ? "1" : "0"
    };

    serverProc = cp.spawn(process.execPath, [serverPath], {
      cwd: projectRoot,
      env,
      windowsHide: true
    });

    status.text = `Tebex Render: Running (:${port})`;

    serverProc.stdout.setEncoding("utf8");
    serverProc.stderr.setEncoding("utf8");

    const handleChunk = (chunk, isErr) => {
      const text = String(chunk || "").trimEnd();
      if (!text) return;
      if (!debug && text.startsWith("[debug]")) return;
      log(isErr ? "[ERR ]" : "[OUT ]", text);
    };

    serverProc.stdout.on("data", (d) => handleChunk(d, false));
    serverProc.stderr.on("data", (d) => handleChunk(d, true));

    serverProc.on("exit", (code, signal) => {
      log("[INFO]", `Server stopped (${signal || code || 0})`);
      serverProc = null;
      clearWatcher();
      status.text = "Tebex Render: Stopped";
    });

    startWatcher(themeFolder, port);
  };

  const restartServer = async () => {
    await stopServer();
    await startServer();
  };

  const toggleDebug = async () => {
    const next = !getDebugEnabled();
    await setDebugEnabled(next);
    log("[INFO]", `Debug logging ${next ? "enabled" : "disabled"}`);
    if (serverProc) await restartServer();
  };

  context.subscriptions.push(
    output,
    status,
    vscode.commands.registerCommand("tebexRender.startServer", startServer),
    vscode.commands.registerCommand("tebexRender.stopServer", async () => {
      if (!serverProc) {
        vscode.window.showInformationMessage("Tebex Render server is not running.");
        return;
      }
      await stopServer();
    }),
    vscode.commands.registerCommand("tebexRender.restartServer", restartServer),
    vscode.commands.registerCommand("tebexRender.toggleDebug", toggleDebug)
  );
}

function deactivate() {}

module.exports = { activate, deactivate };

