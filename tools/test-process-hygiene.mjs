/**
 * 回归测试：单实例锁、悬空 SingletonLock 清理、CDP 目标筛选、端口并行探测、
 * 宿主 /shutdown 与空闲自退、MCP 进程防孤儿退出。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { createHash } from "node:crypto";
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
import { isMainUrl, rankMainTargets, probePort } from "../src/host/cdp.mjs";
import { pickCdpPort } from "../src/host/port-pick.mjs";
import { createInjector } from "../src/host/injector.mjs";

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

  // 4. pickCdpPort 并行快检 + forLaunch 跳过僵死/占用端口（模拟 SkyComputerUseService 继承 9333）
  const blocker = createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const busyPort = blocker.address().port;
  const t0 = Date.now();
  const picked = await pickCdpPort(busyPort, { span: 6 });
  const elapsed = Date.now() - t0;
  const forLaunchPick = await pickCdpPort(busyPort, { span: 6, forLaunch: true });
  blocker.close();
  assert.equal(picked.state, "free");
  assert.notEqual(picked.port, busyPort);
  assert.equal(forLaunchPick.state, "free");
  assert.notEqual(forLaunchPick.port, busyPort);
  assert.ok(elapsed < 2000, "并行端口探测不应慢于 2s，实际 " + elapsed + "ms");
  console.log("✓ 并行 CDP 端口探测与 forLaunch 僵死端口跳过（" + elapsed + "ms，" + busyPort + " → " + picked.port + "）");

  // 4b. probePort 使用 Connection: close 短连接，不残留 Keep-Alive 连接
  let sawCloseHeader = false;
  const cdpStubHttp = createHttpServer((req, res) => {
    if (String(req.headers.connection || "").toLowerCase() === "close") sawCloseHeader = true;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ Browser: "stub/1.0", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/1" }));
  });
  cdpStubHttp.listen(0, "127.0.0.1");
  await once(cdpStubHttp, "listening");
  const stubHttpPort = cdpStubHttp.address().port;
  const probed = await probePort(stubHttpPort);
  assert.equal(probed?.ok, true);
  assert.equal(sawCloseHeader, true, "probePort 必须发 Connection: close 避免 Keep-Alive 套接字残留");
  // forLaunch 即使遇到已有 CDP 端口也必须跳过，寻找真正空闲端口
  const launchSkipCdp = await pickCdpPort(stubHttpPort, { span: 6, forLaunch: true });
  assert.equal(launchSkipCdp.state, "free");
  assert.notEqual(launchSkipCdp.port, stubHttpPort);
  cdpStubHttp.closeAllConnections();
  cdpStubHttp.close();
  console.log("✓ probePort 短连接无 Keep-Alive 残留 & forLaunch 避开已有端口");

  // 4c. injector 启动稳定闸门 + 长驻会话禁止突袭刷新 + 隐藏态自适应降频
  const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const wsFrame = (text) => {
    const body = Buffer.from(text, "utf8");
    const head = body.length < 126
      ? Buffer.from([0x81, body.length])
      : Buffer.from([0x81, 126, (body.length >> 8) & 0xff, body.length & 0xff]);
    return Buffer.concat([head, body]);
  };
  const parseWs = (onMsg) => {
    let b = Buffer.alloc(0);
    return (chunk) => {
      b = Buffer.concat([b, chunk]);
      for (;;) {
        if (b.length < 2) return;
        const op = b[0] & 0x0f;
        const masked = (b[1] & 0x80) !== 0;
        let len = b[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
        const ml = masked ? 4 : 0;
        if (b.length < off + ml + len) return;
        const mask = masked ? b.subarray(off, off + 4) : null;
        off += ml;
        const payload = Buffer.from(b.subarray(off, off + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        b = b.subarray(off + len);
        if (op === 1) onMsg(payload.toString("utf8"));
      }
    };
  };

  const sim = { bootAge: 800, bootReady: "interactive", bootShell: false, cspBlocked: true, vis: "hidden", reloads: 0, sockets: new Set() };
  const injServer = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "stub/1.0", webSocketDebuggerUrl: "ws://127.0.0.1:" + injPort + "/devtools/browser/s" }));
      return;
    }
    if (u.pathname === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "MAIN1", type: "page", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:" + injPort + "/devtools/page/MAIN1" }]));
      return;
    }
    res.writeHead(404).end();
  });
  injServer.on("upgrade", (req, socket) => {
    const acc = createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acc + "\r\n\r\n");
    sim.sockets.add(socket);
    socket.on("close", () => sim.sockets.delete(socket));
    socket.on("data", parseWs((txt) => {
      const msg = JSON.parse(txt);
      if (msg.method === "Page.reload") {
        sim.reloads++;
        sim.cspBlocked = false;
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: {} })));
        setTimeout(() => {
          try { socket.write(wsFrame(JSON.stringify({ method: "Page.frameNavigated", params: { frame: { url: "app://-/index.html" } } }))); } catch {}
        }, 15);
        return;
      }
      if (msg.method === "Page.getFrameTree") {
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { url: "app://-/index.html", loaderId: "L1" } } } })));
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const expr = String(msg.params?.expression || "");
        let val = true;
        if (expr.length > 4000) val = { ok: true, installed: true, version: "stub" };
        else if (expr.includes("securitypolicyviolation")) val = sim.cspBlocked ? "csp-blocked" : "ready";
        else if (expr.includes("document.readyState") && expr.includes("performance.now()")) val = { ready: sim.bootReady, age: sim.bootAge, shell: sim.bootShell };
        else if (expr.includes("performance.timeOrigin")) val = { o: 1795800000000, a: true, v: sim.vis };
        else if (expr.includes("__CWE?.panel")) val = true;
        socket.write(wsFrame(JSON.stringify({ id: msg.id, result: { result: { type: typeof val, value: val } } })));
        return;
      }
      socket.write(wsFrame(JSON.stringify({ id: msg.id, result: {} })));
    }));
  });
  injServer.listen(0, "127.0.0.1");
  await once(injServer, "listening");
  const injPort = injServer.address().port;
  const inj = createInjector({
    port: injPort,
    mainUrl: "app://-/index.html",
    reloadSettleMs: 4000,
    maxReloadAgeMs: 120000,
    watchIntervalMs: 80,
    adaptiveWatch: true,
    visibleWatchMs: 200,
    hiddenWatchMs: 450,
  });
  try {
    await inj.start();
    // 场景 A：刚启动 800ms 且未就绪 → 绝不触发 Page.reload（避免打断 bootstrap-import-main）
    const rEarly = await inj.apply({ base: "http://127.0.0.1:59999", enabled: true });
    assert.equal(rEarly.reason, "waiting-for-bootstrap");
    assert.equal(sim.reloads, 0, "启动期内绝不能调用 Page.reload");

    // 场景 B：长驻会话（已运行 5 分钟）→ 绝不突袭刷新打断 GPT Work
    sim.bootReady = "complete";
    sim.bootShell = true;
    sim.bootAge = 300000;
    const rOld = await inj.apply({ base: "http://127.0.0.1:59999", enabled: true }, { reason: "event:apply" });
    assert.equal(rOld.reason, "csp-reload-skipped");
    assert.equal(sim.reloads, 0, "长驻窗口绝不能触发突袭刷新");

    // 场景 C：冷启动已稳定（age=6s，shell 就绪）→ 允许且仅触发一次重载
    sim.bootAge = 6000;
    const rOk = await inj.apply({ base: "http://127.0.0.1:59999", enabled: true }, { reason: "event:apply" });
    assert.equal(rOk.reason, "reloading");
    assert.equal(sim.reloads, 1, "稳定后的冷启动主窗口应允许触发 1 次重载");

    // 场景 D：注入成功且页面处于 hidden 态 → 看门狗自动降频至 hiddenWatchMs
    sim.cspBlocked = false;
    await inj.apply({ base: "http://127.0.0.1:59999", enabled: true }, { reason: "event:apply" });
    for (let i = 0; i < 40 && inj.state.watchDelayMs < 450; i++) await new Promise((r) => setTimeout(r, 40));
    assert.equal(inj.state.pageVisibility, "hidden");
    assert.equal(inj.state.watchDelayMs, 450, "后台隐藏态看门狗应自动降频至 hiddenWatchMs");
    console.log("✓ injector 启动稳定闸门、长驻 Work 防刷新与后台隐藏态自动降频");
  } finally {
    await inj.stop();
    for (const s of sim.sockets) { try { s.destroy(); } catch {} }
    injServer.closeAllConnections();
    injServer.close();
  }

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
