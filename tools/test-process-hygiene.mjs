/**
 * 回归测试：单实例锁、悬空 SingletonLock 清理、CDP 目标筛选、端口并行探测、
 * 宿主 /shutdown 与空闲自退、MCP 进程防孤儿退出。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  acquireLock,
  releaseLock,
  readSingletonInfo,
  clearStaleSingleton,
  pathEntryExists,
} from "../src/host/lock.mjs";
import { isMainUrl, rankMainTargets } from "../src/host/cdp.mjs";
import { pickCdpPort } from "../src/host/port-pick.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "cwe-hygiene-"));

try {
  // 1. 原子单实例锁
  const lockPath = join(tmp, "test.lock");
  const l1 = acquireLock(lockPath, { role: "daemon", script: "test-process-hygiene.mjs" });
  assert.equal(l1.acquired, true, "首次抢锁应成功");
  const l2 = acquireLock(lockPath, { role: "daemon", script: "test-process-hygiene.mjs" });
  assert.equal(l2.acquired, false, "同进程存活时第二次抢锁应拒绝");
  assert.equal(l2.owner?.pid, process.pid);
  assert.equal(releaseLock(lockPath, 999999), false, "非持有者 pid 不能释放锁");
  l1.release();
  assert.equal(existsSync(lockPath), false, "持有者释放后锁文件应删除");

  // 死 PID 陈旧锁自动回收
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, role: "daemon", script: "cwe.mjs" }));
  const l3 = acquireLock(lockPath, { role: "daemon", script: "test-process-hygiene.mjs" });
  assert.equal(l3.acquired, true, "死 PID 陈旧锁应自动回收");
  l3.release();
  console.log("✓ 原子单实例锁与陈旧锁回收");

  // 2. Chromium 悬空软链 SingletonLock 检测与清理
  const supportDir = join(tmp, "AppSupport");
  const codexDir = join(supportDir, "Codex");
  mkdirSync(codexDir, { recursive: true });
  symlinkSync("test-mac.local-999999", join(codexDir, "SingletonLock"));
  symlinkSync("1234567890", join(codexDir, "SingletonCookie"));
  symlinkSync("/nonexistent/socket/path", join(codexDir, "SingletonSocket"));

  // 验证 Node existsSync 对悬空软链确实会返回 false，而 pathEntryExists 返回 true
  assert.equal(existsSync(join(codexDir, "SingletonLock")), false);
  assert.equal(pathEntryExists(join(codexDir, "SingletonLock")), true);

  const deadInfo = readSingletonInfo("/Applications/ChatGPT.app", { supportDir });
  assert.equal(deadInfo?.pid, 999999);
  assert.equal(deadInfo?.alive, false);

  const cleared = clearStaleSingleton("/Applications/ChatGPT.app", { supportDir });
  assert.match(cleared, /^cleared:3 /, "死进程遗留的 3 个悬空软链必须全清掉: " + cleared);
  assert.equal(pathEntryExists(join(codexDir, "SingletonLock")), false);
  assert.equal(pathEntryExists(join(codexDir, "SingletonCookie")), false);
  assert.equal(pathEntryExists(join(codexDir, "SingletonSocket")), false);

  // 活进程锁绝不能清
  symlinkSync("test-mac.local-" + process.pid, join(codexDir, "SingletonLock"));
  const aliveRes = clearStaleSingleton("/Applications/ChatGPT.app", { supportDir });
  assert.equal(aliveRes, "alive:" + process.pid);
  assert.equal(pathEntryExists(join(codexDir, "SingletonLock")), true);
  console.log("✓ 悬空 SingletonLock 检测清理与活进程保护");

  // 3. isMainUrl 与 rankMainTargets（保护 Work 模式 / 浮层 / 副窗不被误连）
  assert.equal(isMainUrl("app://-/index.html"), true);
  assert.equal(isMainUrl("app://-/index.html?thread=1"), true);
  for (const route of ["/avatar-overlay", "/detached-window", "/companion", "/mini", "/computer-use", "/cua", "/work-overlay", "/popout"]) {
    assert.equal(isMainUrl("app://-/index.html?initialRoute=" + encodeURIComponent(route)), false, "应排除副窗路由: " + route);
  }
  const ranked = rankMainTargets([
    { id: "secondary", url: "app://-/index.html?initialRoute=%2Fsettings" },
    { id: "overlay", url: "app://-/index.html?initialRoute=%2Fcomputer-use" },
    { id: "primary", url: "app://-/index.html" },
  ]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, "primary", "裸主窗口 URL 应排在第一位");
  console.log("✓ CDP 主窗口筛选与 Work/浮层路由隔离");

  // 4. pickCdpPort 并行快检（跳过非 CDP 占用端口且在 1.5s 内返回）
  const blocker = createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const busyPort = blocker.address().port;
  const t0 = Date.now();
  const picked = await pickCdpPort(busyPort, { span: 6 });
  const elapsed = Date.now() - t0;
  blocker.close();
  assert.equal(picked.state, "free");
  assert.notEqual(picked.port, busyPort);
  assert.ok(elapsed < 2000, "并行端口探测不应慢于 2s，实际 " + elapsed + "ms");
  console.log("✓ 并行 CDP 端口探测（" + elapsed + "ms，跳过占用端口 " + busyPort + " → " + picked.port + "）");

  // 5. 守护单实例锁 + /shutdown + 空闲自退（在独立 CWE_DATA_DIR 子进程中测，不污染用户真实数据）
  const dataDir = join(tmp, "data");
  mkdirSync(dataDir, { recursive: true });
  const daemonTestCode = `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { startDaemon, readRuntime, DAEMON_LOCK_PATH } from ${JSON.stringify(join(ROOT, "src/host/daemon.mjs"))};

    let shutdownReason = null;
    const d1 = await startDaemon({ port: 59871, managedBy: "watch", onShutdown: (r) => { shutdownReason = r; } });
    assert.equal(readRuntime()?.managedBy, "watch");
    assert.equal(existsSync(DAEMON_LOCK_PATH), true);

    let dupErr = null;
    try { await startDaemon({ port: 59871 }); } catch (e) { dupErr = e; }
    assert.equal(dupErr?.code, "CWE_ALREADY_RUNNING", "第二个守护必须被锁挡住");

    const res = await fetch(d1.url + "/wallpaper-engine/shutdown", { method: "POST" });
    assert.equal(res.status, 200);
    for (let i = 0; i < 40 && shutdownReason === null; i++) await new Promise((r) => setTimeout(r, 30));
    assert.equal(shutdownReason, "http-shutdown");
    assert.equal(readRuntime(), null, "shutdown 后 runtime.json 应被清空");
    assert.equal(existsSync(DAEMON_LOCK_PATH), false, "shutdown 后 daemon.lock 应被释放");

    // 空闲自退测试
    let idleReason = null;
    await startDaemon({ port: 59872, idleShutdownMs: 250, onShutdown: (r) => { idleReason = r; } });
    for (let i = 0; i < 60 && idleReason === null; i++) await new Promise((r) => setTimeout(r, 40));
    assert.equal(idleReason, "idle", "无 CDP 连接超时后应自动退出");
    assert.equal(existsSync(DAEMON_LOCK_PATH), false);
    console.log("DAEMON_LIFECYCLE_OK");
  `;
  const dChild = spawn(process.execPath, ["--input-type=module", "-e", daemonTestCode], {
    env: { ...process.env, CWE_DATA_DIR: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let dOut = "", dErr = "";
  dChild.stdout.on("data", (c) => { dOut += c; });
  dChild.stderr.on("data", (c) => { dErr += c; });
  const [dCode] = await once(dChild, "exit");
  assert.equal(dCode, 0, "守护生命周期测试失败: " + dErr + dOut);
  assert.match(dOut, /DAEMON_LIFECYCLE_OK/);
  console.log("✓ 守护单实例锁、HTTP /shutdown 与无 CDP 空闲自退");

  // 6. MCP server：无 CDP 时 wallpaper_status 不拉起多余守护，且 stdin 关闭后立刻退出不留孤儿进程
  const mcpDataDir = join(tmp, "mcp-data");
  mkdirSync(mcpDataDir, { recursive: true });
  writeFileSync(join(mcpDataDir, "config.json"), JSON.stringify({ cwePort: 59879 }));
  const mcp = spawn(process.execPath, [join(ROOT, "mcp/server.mjs")], {
    env: { ...process.env, CWE_DATA_DIR: mcpDataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buf = "";
  mcp.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const s = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (s) lines.push(JSON.parse(s));
    }
  });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wallpaper_status", arguments: {} } }) + "\n");
  for (let i = 0; i < 60 && lines.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(lines.length, 2, "应收到 initialize 与 wallpaper_status 响应");
  const statusPayload = JSON.parse(lines[1].result.content[0].text);
  assert.equal(statusPayload.daemon, "stopped");
  assert.equal(statusPayload.cdpAvailable, false);
  assert.equal(existsSync(join(mcpDataDir, "daemon.lock")), false, "无 CDP 时 wallpaper_status 不应拉起守护进程");
  assert.equal(existsSync(join(mcpDataDir, "runtime.json")), false);

  mcp.stdin.end();
  const exited = await Promise.race([
    once(mcp, "exit").then(([code]) => ({ exited: true, code })),
    new Promise((r) => setTimeout(() => r({ exited: false }), 2500)),
  ]);
  if (!exited.exited) mcp.kill("SIGKILL");
  assert.equal(exited.exited, true, "stdin 关闭后 MCP server 应立即退出，不留孤儿进程");
  console.log("✓ MCP 防多余拉起与 stdin 关闭即退（不留孤儿进程）");

  console.log("PROCESS_HYGIENE_PASS");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
