import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import {
  getStartupEntryPath,
  resolveServerScriptPath,
  resolveBootEntry,
  isAutoStartEnabled,
  getAutoStartInfo,
  enableAutoStart,
  disableAutoStart,
} from "../src/cli/daemon/autostart.js";
import { hasValidVbsTargets } from "../src/cli/daemon/autostartWin.js";
import { runAutostartBoot } from "../src/cli/daemon/boot.js";
import { settingsRouter } from "../src/server/routes/apiSettings.js";

function withIsolatedAutostartDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-autostart-test-"));
    const prev = process.env.MAPIGATE_AUTOSTART_DIR;
    process.env.MAPIGATE_AUTOSTART_DIR = tmpDir;
    try {
      await fn(tmpDir);
    } finally {
      if (prev === undefined) {
        delete process.env.MAPIGATE_AUTOSTART_DIR;
      } else {
        process.env.MAPIGATE_AUTOSTART_DIR = prev;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test(
  "Autostart - getStartupEntryPath returns a valid isolated path for platform",
  withIsolatedAutostartDir((tmpDir) => {
    const targetPath = getStartupEntryPath();
    assert.ok(targetPath, "Expected targetPath to be non-empty");
    assert.ok(targetPath.startsWith(tmpDir), "Expected targetPath inside isolated test dir");
    if (process.platform === "win32") {
      assert.ok(targetPath.endsWith(".vbs"), "Expected .vbs extension on Windows");
    } else if (process.platform === "darwin") {
      assert.ok(targetPath.endsWith(".plist"), "Expected .plist extension on macOS");
    } else if (process.platform === "linux") {
      assert.ok(targetPath.endsWith(".desktop"), "Expected .desktop extension on Linux");
    }
  })
);

test("Autostart - resolveServerScriptPath and resolveBootEntry never select .ts or bin/mapigate.js", () => {
  const scriptPath = resolveServerScriptPath();
  if (scriptPath) {
    assert.ok(fs.existsSync(scriptPath), `Script path ${scriptPath} does not exist`);
    assert.ok(scriptPath.endsWith(".js"), `Expected .js server entrypoint, got ${scriptPath}`);
    assert.ok(!scriptPath.endsWith(path.join("bin", "mapigate.js")), "Must not fall back to CLI bin");
  }

  const bootEntry = resolveBootEntry();
  if (bootEntry) {
    assert.ok(fs.existsSync(bootEntry.scriptPath));
    assert.ok(bootEntry.scriptPath.endsWith(".js"));
  }
});

test(
  "Autostart - getAutoStartInfo returns structured object",
  withIsolatedAutostartDir(() => {
    const info = getAutoStartInfo();
    assert.equal(typeof info.enabled, "boolean");
    assert.equal(info.platform, process.platform);
    assert.ok(info.targetPath);
  })
);

test(
  "Autostart - enable and disable cycle in isolated dir",
  withIsolatedAutostartDir((tmpDir) => {
    const dummyScript = path.join(tmpDir, "dummy-server.js");
    fs.writeFileSync(dummyScript, "// dummy\n", "utf8");

    const targetPath = getStartupEntryPath();
    assert.ok(targetPath);

    assert.equal(isAutoStartEnabled(), false);
    const enabledRes = enableAutoStart(dummyScript);
    assert.equal(enabledRes, true);
    assert.equal(isAutoStartEnabled(), true);

    if (process.platform === "win32") {
      assert.ok(fs.existsSync(targetPath));
      const buf = fs.readFileSync(targetPath);
      assert.equal(buf[0], 0xff, "Expected UTF-16LE BOM byte 0");
      assert.equal(buf[1], 0xfe, "Expected UTF-16LE BOM byte 1");
      const content = buf.subarray(2).toString("utf16le");
      assert.ok(content.includes("WScript.Shell"));
      assert.ok(content.includes(dummyScript));
      assert.equal(hasValidVbsTargets(targetPath), true);

      // Removing target script must invalidate autostart status
      fs.unlinkSync(dummyScript);
      assert.equal(hasValidVbsTargets(targetPath), false);
      assert.equal(isAutoStartEnabled(), false);
    }

    const disabledRes = disableAutoStart();
    assert.equal(disabledRes, true);
    assert.equal(isAutoStartEnabled(), false);
  })
);

test(
  "Autostart - Windows VBS supports spaces and Unicode characters in target script path",
  withIsolatedAutostartDir((tmpDir) => {
    if (process.platform !== "win32") return;
    const unicodeSubdir = path.join(tmpDir, "Thư mục tiếng Việt");
    fs.mkdirSync(unicodeSubdir, { recursive: true });
    const unicodeScript = path.join(unicodeSubdir, "boot entry.js");
    fs.writeFileSync(unicodeScript, "// unicode test\n", "utf8");

    const targetPath = getStartupEntryPath()!;
    assert.equal(enableAutoStart(unicodeScript), true);
    assert.equal(hasValidVbsTargets(targetPath), true);
    assert.equal(isAutoStartEnabled(), true);
  })
);

test("Autostart - runAutostartBoot skips duplicate launch when Mapigate health endpoint responds", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-boot-test-"));
  const prevDataDir = process.env.MAPIGATE_DATA_DIR;
  const prevPort = process.env.PORT;
  const prevHost = process.env.HOST;

  const mockApp = express();
  mockApp.get("/health", (_req, res) => {
    res.json({ status: "ok", app: "Mapigate" });
  });
  const server = mockApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as any).port;

  process.env.MAPIGATE_DATA_DIR = tmpDataDir;
  process.env.PORT = String(port);
  process.env.HOST = "127.0.0.1";

  try {
    const ok = await runAutostartBoot();
    assert.equal(ok, true);
    const logPath = path.join(tmpDataDir, "server.log");
    assert.ok(fs.existsSync(logPath), "Expected boot log file to be created");
    const logText = fs.readFileSync(logPath, "utf8");
    assert.ok(logText.includes("skipping duplicate launch"));
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevDataDir === undefined) delete process.env.MAPIGATE_DATA_DIR;
    else process.env.MAPIGATE_DATA_DIR = prevDataDir;
    if (prevPort === undefined) delete process.env.PORT;
    else process.env.PORT = prevPort;
    if (prevHost === undefined) delete process.env.HOST;
    else process.env.HOST = prevHost;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test(
  "Autostart - REST endpoints GET and POST /api/settings/autostart",
  withIsolatedAutostartDir(async (tmpDir) => {
    const app = express();
    app.use(express.json());
    app.use("/api/settings", settingsRouter);

    const server = app.listen(0);
    const address = server.address() as any;
    const port = address.port;

    // Ensure a valid built script exists if dist/ isn't built in this environment
    const hasBuiltEntry = Boolean(resolveBootEntry());

    try {
      const getRes = await fetch(`http://127.0.0.1:${port}/api/settings/autostart`);
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as any;
      assert.equal(typeof getBody.enabled, "boolean");
      assert.equal(getBody.platform, process.platform);
      assert.ok(String(getBody.targetPath).startsWith(tmpDir));

      const postEnable = await fetch(`http://127.0.0.1:${port}/api/settings/autostart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      const enableBody = (await postEnable.json()) as any;
      if (hasBuiltEntry) {
        assert.equal(postEnable.status, 200);
        assert.equal(enableBody.success, true);
        assert.equal(enableBody.enabled, true);
      } else {
        assert.equal(postEnable.status, 400);
        assert.equal(enableBody.success, false);
        assert.ok(enableBody.error);
      }

      const postDisable = await fetch(`http://127.0.0.1:${port}/api/settings/autostart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(postDisable.status, 200);
      const disableBody = (await postDisable.json()) as any;
      assert.equal(disableBody.success, true);
      assert.equal(disableBody.enabled, false);
    } finally {
      server.close();
    }
  })
);
