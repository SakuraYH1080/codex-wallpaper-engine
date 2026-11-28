#!/usr/bin/env node
/**
 * bin/cwe-watch.mjs —— 轻量单进程看门人 + 按需托管宿主守护（PID 绑定端口监听版）
 *
 * 端口监听与低占用规则：
 *   1. 单进程合并 + 严格单实例：watch.lock + daemon.lock 保证全程最多 1 个 Node 进程。
 *   2. PID 绑定端口监听（核心改进）：
 *      · Codex 存活且托管宿主已运行期间：不再每 8s HTTP 轮询 /json/version，
 *        0 额外 TCP 连接、0 网络 I/O、0 /bin/ps 子进程，仅每 5s 做一次 process.kill(pid, 0)；
 *      · 休眠 / 长时间不用 / App Nap 期间绝不误判「端口关闭」而拆毁宿主，
 *        避免唤醒后更换本地端口或再次触发 Page.reload 打断 GPT Work；
 *      · Codex 主进程真正退出后立即关闭托管宿主，2s 内释放 HTTP 端口与 CDP 套接字。
 *   3. 防僵尸端口冲突与启动期避让：
 *      · 重开 Codex 前等待 600ms 让子进程释放端口，并用 pickCdpPort(..., { forLaunch: true })
 *        强制挑选真正空闲端口（避开 SkyComputerUseService 等子进程继承遗留的僵死 LISTEN 端口）；
 *      · 端口打开后给 Electron 预留启动缓冲，再连入 CDP，彻底避开 bootstrap-import-main 窗口期；
 *      · 所有 /json/version 探测均走短连接（agent:false + Connection:close），不残留 Keep-Alive 连接。
 *   4. 保护 GPT Work / Computer Use：
 *      · 经 macOS LaunchServices（/usr/bin/open -a）启动，保留完整 TCC 权限与用户环境；
 *      · 绝不因主窗口隐藏/切换/无页面而杀死已稳定运行的 Codex。
 *
 * 日志：~/.codex-wallpaper-engine/watch.log
 * 开机自启：node bin/cwe.mjs autostart on
 */

import { existsSync, readFileSync, appendFileSync, writeFileSync, statSync, watch as fsWatch } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { findAppBinary } from "../src/host/app-path.mjs";
import { startDaemon, readRuntime } from "../src/host/daemon.mjs";
import { probePort } from "../src/host/cdp.mjs";
import { pickCdpPort } from "../src/host/port-pick.mjs";
import {
  acquireLock,
  clearStaleSingleton,
  candidateSingletonDirs,
  isPidAlive,
  launchCodexApp,
  pidStat,
  readSingletonInfo,
} from "../src/host/lock.mjs";

const DATA_DIR = process.env.CWE_DATA_DIR || join(homedir(), ".codex-wallpaper-engine");
const CONFIG_PATH = join(DATA_DIR, "config.json");
const WATCH_LOG = join(DATA_DIR, "watch.log");
const WATCH_LOCK_PATH = join(DATA_DIR, "watch.lock");
const LOG_MAX = 1024 * 1024;

// 自适应巡检节奏：
// - Codex 存活且宿主已托管：5s 一次纯 isPidAlive(pid) 系统调用（零 fork、零网络、零读盘）；
// - Codex 存活但等待 CDP 就绪：1.5s 一次短连接探活；
// - Codex 未运行：2s 轻巡（fs.watch 毫秒级唤醒），30s 才做一次兜底全机 ps。
const IDLE_TICK_MS = 2000;
const RUNNING_WAIT_CDP_MS = 1500;
const RUNNING_HOSTED_TICK_MS = 5000;
const FALLBACK_PS_MS = 30000;
const APP_CACHE_MS = 60000;
const CFG_STAT_MS = 5000;
const LAUNCH_WINDOW_SEC = 5;
const SWAP_COOLDOWN_MS = 20000;
const POST_QUIT_SETTLE_MS = 600;
const POST_CDP_BOOT_SETTLE_MS = 2500;
const HOST_START_COOLDOWN_MS = 12000;
const HOST_EXIT_GRACE_MS = 2000;
const NO_CDP_NOTE_MS = 60000;
const GRACEFUL_QUIT_MS = 8000;
const LAUNCH_WINDOW_WAIT_MS = 25000;

const pad2 = (n) => String(n).padStart(2, "0");
const stamp = () => {
  const d = new Date();
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
    " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
};

function rotate() {
  try {
    if (!existsSync(WATCH_LOG)) return;
    const buf = readFileSync(WATCH_LOG);
    if (buf.length <= LOG_MAX) return;
    writeFileSync(WATCH_LOG, buf.subarray(buf.length - Math.floor(LOG_MAX / 2)));
  } catch {}
}

function log(msg) {
  const line = "[" + stamp() + "] " + msg;
  try { appendFileSync(WATCH_LOG, line + "\n", "utf8"); } catch {}
  if (process.stdout.isTTY) process.stdout.write(line + "\n");
}

// ---- 配置与可执行文件缓存（按节流 stat / mtime / TTL） ----

let cfgCache = { checkedAt: 0, mtimeMs: -1, value: {} };
function readConfig({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - cfgCache.checkedAt < CFG_STAT_MS) return cfgCache.value;
  cfgCache.checkedAt = now;
  try {
    const st = statSync(CONFIG_PATH);
    if (st.mtimeMs === cfgCache.mtimeMs) return cfgCache.value;
    const j = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const val = j && typeof j === "object" ? j : {};
    cfgCache = { checkedAt: now, mtimeMs: st.mtimeMs, value: val };
    return val;
  } catch {
    return cfgCache.value || {};
  }
}

let appCache = { at: 0, value: null };
function getAppBinary() {
  const now = Date.now();
  if (appCache.value && now - appCache.at < APP_CACHE_MS) return appCache.value;
  appCache = { at: now, value: findAppBinary() };
  return appCache.value;
}

/** ps 的 etime 形如 12 / 1:02 / 1:02:03 / 2-01:02:03，统一化成秒。 */
function etimeToSec(s) {
  if (!s) return null;
  let days = 0;
  let rest = String(s).trim();
  const dash = rest.indexOf("-");
  if (dash >= 0) { days = Number(rest.slice(0, dash)) || 0; rest = rest.slice(dash + 1); }
  const parts = rest.split(":").map((x) => Number(x) || 0);
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 1) return days * 86400 + parts[0];
  return null;
}

function parseMainCmd(cmd, binary) {
  if (!cmd) return null;
  if (cmd !== binary && !cmd.startsWith(binary + " ")) return null;
  if (cmd.indexOf("--type=") >= 0) return null;
  const mPort = /--remote-debugging-port=(\d+)/.exec(cmd);
  return { hasPort: !!mPort, port: mPort ? Number(mPort[1]) : 0 };
}

/** 全机扫描兜底（仅在 SingletonLock 未命中且到达低频 30s 间隔时调用）。 */
function scanMainProcesses(binary) {
  let out = "";
  try {
    out = execFileSync("/bin/ps", ["-Ao", "pid=,etime=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
      timeout: 3000,
    });
  } catch {
    return [];
  }
  const rows = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const m = /^(\d+)\s+(\S+)\s+(.*)$/.exec(t);
    if (!m) continue;
    const parsed = parseMainCmd(m[3], binary);
    if (!parsed) continue;
    rows.push({ pid: Number(m[1]), etime: m[2], hasPort: parsed.hasPort, port: parsed.port });
  }
  return rows;
}

/**
 * 零 fork 优先探测 Codex 主进程：
 *   1. 若已追踪的 PID 仍活着 → 直接复用（0 次子进程调用）；
 *   2. 读 Chromium SingletonLock 软链获取 PID → 只在发现新 PID 时查单进程 ps -p；
 *   3. 否则每 FALLBACK_PS_MS (30s) 才做一次全机 ps 兜底。
 */
let tracked = null; // { pid, etime, etimeSec, hasPort, port, seenAt }
let lastFullScanAt = 0;

function detectMainProcess(app, { forceScan = false } = {}) {
  if (!app?.bin) return null;

  if (!forceScan && tracked && isPidAlive(tracked.pid)) {
    return tracked;
  }
  if (tracked && !isPidAlive(tracked.pid)) {
    log("info 监测到 Codex pid=" + tracked.pid + " 已退出");
    tracked = null;
  }

  // 快路径：从 SingletonLock 软链直取 PID（悬空软链由 lstatSync/readlinkSync 直接读取）
  const sInfo = readSingletonInfo(app.bundle);
  if (sInfo && sInfo.pid > 0 && sInfo.alive) {
    const st = pidStat(sInfo.pid);
    const parsed = st ? parseMainCmd(st.command, app.bin) : null;
    if (st && parsed) {
      tracked = {
        pid: st.pid,
        etime: st.etime,
        etimeSec: etimeToSec(st.etime),
        hasPort: parsed.hasPort,
        port: parsed.port,
        seenAt: Date.now(),
      };
      return tracked;
    }
  }

  const now = Date.now();
  if (!forceScan && now - lastFullScanAt < FALLBACK_PS_MS) return null;
  lastFullScanAt = now;

  const rows = scanMainProcesses(app.bin);
  if (!rows.length) return null;
  const pick = rows.find((r) => r.hasPort) || rows[0];
  tracked = {
    pid: pick.pid,
    etime: pick.etime,
    etimeSec: etimeToSec(pick.etime),
    hasPort: pick.hasPort,
    port: pick.port,
    seenAt: now,
  };
  return tracked;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function quitAndWait(pid, timeoutMs) {
  try { process.kill(pid, "SIGTERM"); } catch { return !isPidAlive(pid); }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

async function gracefulQuit(bundle, pid, timeoutMs) {
  const name = String(bundle || "").split("/").pop().replace(/\.app$/i, "");
  if (name) {
    try {
      execFileSync("/usr/bin/osascript", ["-e", 'tell application "' + name + '" to quit'], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 4000,
      });
    } catch {}
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return quitAndWait(pid, 2000);
}

/** 一次性短连接检测 CDP 端口是否真正可用（不留 Keep-Alive TCP 连接）。 */
async function cdpAlive(port) {
  return !!(await probePort(port, { timeoutMs: 1200 }));
}

async function externalHostAlive() {
  const rt = readRuntime();
  if (!rt || rt.pid === process.pid) return false;
  if (!isPidAlive(rt.pid)) return false;
  try {
    const res = await fetch(rt.url + "/wallpaper-engine/status", {
      signal: AbortSignal.timeout(1200),
      headers: { connection: "close" },
    });
    return res.ok;
  } catch { return false; }
}

function notify(title, body) {
  try {
    const child = spawn("/usr/bin/osascript", [
      "-e", "on run argv",
      "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e", "end run",
      title, body,
    ], { stdio: "ignore", detached: true });
    child.once("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}

// ---- 进程内按需托管宿主（严格绑定 Codex PID 生命周期） ----

let hostedDaemon = null;
let hostedCdpPort = 0;
let hostedForPid = 0;
let codexExitedSince = 0;
let pausedForCodexPid = 0;
let lastHostStartAt = 0;
let lastNoCdpNoteAt = 0;
let lastLaunchedPort = 0;

async function ensureHostedDaemon(port, codexPid) {
  if (hostedDaemon) {
    if (hostedCdpPort !== port) {
      log("info CDP 端口变化（" + hostedCdpPort + " → " + port + "），重建托管宿主");
      await stopHostedDaemon("port-changed");
    } else {
      hostedForPid = codexPid || hostedForPid;
      return true;
    }
  }
  if (pausedForCodexPid && codexPid && pausedForCodexPid === codexPid) return false;
  if (await externalHostAlive()) return true;

  const now = Date.now();
  if (now - lastHostStartAt < HOST_START_COOLDOWN_MS) return false;
  lastHostStartAt = now;

  try {
    const d = await startDaemon({
      port,
      managedBy: "watch",
      onShutdown: (reason) => {
        if (hostedDaemon === d) {
          hostedDaemon = null;
          hostedCdpPort = 0;
          hostedForPid = 0;
        }
        if (reason === "http-shutdown") {
          pausedForCodexPid = tracked?.pid || codexPid || -1;
          log("info 收到手动停止请求，已关闭托管宿主（本轮 Codex 会话内不再自动拉起）");
        }
      },
    });
    hostedDaemon = d;
    hostedCdpPort = d.cdpPort || port;
    hostedForPid = codexPid || 0;
    codexExitedSince = 0;
    log("info 已在进程内启动托管宿主 " + d.url + "（CDP " + hostedCdpPort + (hostedForPid ? " · Codex pid=" + hostedForPid : "") + "）");
    return true;
  } catch (e) {
    if (e && e.code === "CWE_ALREADY_RUNNING") {
      log("info 检测到已有外部守护进程 pid=" + (e.owner?.pid || "?") + "，跳过重复启动");
      return true;
    }
    log("warn 进程内启动宿主失败: " + ((e && e.message) || e));
    return false;
  }
}

async function stopHostedDaemon(reason = "codex-closed") {
  const d = hostedDaemon;
  if (!d) return;
  hostedDaemon = null;
  hostedCdpPort = 0;
  hostedForPid = 0;
  try {
    await d.close(reason);
  } catch (e) {
    log("warn 关闭托管宿主异常: " + ((e && e.message) || e));
  }
}

// ---- 主循环 ----

let lastSwapAt = 0;
let lastBareNoteAt = 0;
let notifiedPid = 0;
let stopping = false;
let wakeResolve = null;

function wakeNow() {
  if (wakeResolve) {
    const r = wakeResolve;
    wakeResolve = null;
    r();
  }
}

function waitTick(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      if (wakeResolve === done) wakeResolve = null;
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(t);
      resolve();
    };
    wakeResolve = done;
  });
}

async function tick() {
  const cfg = readConfig();
  const preferredPort = Number(cfg.cwePort) || 9333;
  const autoRelaunch = cfg.cweAutoRelaunch !== false;
  const app = getAppBinary();
  const proc = detectMainProcess(app);

  // 如果 Codex 换了新 PID 或退出，解除上一次 cwe stop 的暂停标记
  if (pausedForCodexPid && (!proc || proc.pid !== pausedForCodexPid)) {
    pausedForCodexPid = 0;
  }

  // ---- 一、刚通过 Dock 启动且无调试端口 → 温和退出并通过 LaunchServices 在空闲端口重开 ----
  if (autoRelaunch && app?.bundle && proc && !proc.hasPort) {
    const ageSec = proc.etimeSec;
    if (ageSec !== null && ageSec <= LAUNCH_WINDOW_SEC) {
      const now = Date.now();
      if (now - lastSwapAt >= SWAP_COOLDOWN_MS) {
        lastSwapAt = now;
        log("info 发现刚启动的 Codex pid=" + proc.pid + "（" + proc.etime + "）无调试端口，温和退出并通过 LaunchServices 带端口重开");
        if (await gracefulQuit(app.bundle, proc.pid, GRACEFUL_QUIT_MS)) {
          tracked = null;
          // 给 LaunchServices 与子进程一点退场缓冲，避免旧子进程还占着端口或单例文件
          await sleep(POST_QUIT_SETTLE_MS);
          const single = clearStaleSingleton(app.bundle);
          log("info 单例自检: " + single);
          // 强制选真正空闲端口，避开 SkyComputerUseService 等子进程继承遗留的僵死 LISTEN 端口
          const pick = await pickCdpPort(preferredPort, { forLaunch: true });
          const launchPort = pick.port;
          lastLaunchedPort = launchPort;
          if (launchPort !== preferredPort) {
            log("info 首选端口 " + preferredPort + " 被占用或未释放，改用空闲端口 " + launchPort);
          }
          const launched = launchCodexApp(app, launchPort, { log });
          if (launched.ok) {
            log("info 已通过 " + launched.method + " 以 --remote-debugging-port=" + launchPort + " 启动 Codex");
            const deadline = Date.now() + LAUNCH_WINDOW_WAIT_MS;
            let ready = false;
            while (!stopping && Date.now() < deadline) {
              if (await cdpAlive(launchPort)) { ready = true; break; }
              await sleep(500);
            }
            if (ready) {
              log("info 新实例 CDP 端口 " + launchPort + " 已就绪，等待 bootstrap 稳定后接管");
              // 给 Electron early-bootstrap / app-server 留足启动时间再挂 CDP
              await sleep(POST_CDP_BOOT_SETTLE_MS);
              detectMainProcess(app, { forceScan: true });
            } else {
              log("warn " + Math.round(LAUNCH_WINDOW_WAIT_MS / 1000) + "s 内未检测到新实例 CDP 端口 " + launchPort + "，保留进程继续观察");
            }
          } else {
            log("warn Codex 重开失败，可手动运行 cwe launch");
          }
        } else {
          log("warn Codex 未在 " + Math.round(GRACEFUL_QUIT_MS / 1000) + "s 内退出，保留现有进程");
        }
      }
    } else if (Date.now() - lastBareNoteAt > 60000) {
      lastBareNoteAt = Date.now();
      log("warn Codex 已在运行但未带调试端口（pid=" + proc.pid + " 已跑 " + proc.etime + "，为保护当前会话/Work 任务不自动重启）。");
      if (notifiedPid !== proc.pid) {
        notifiedPid = proc.pid;
        notify("壁纸引擎：Codex 未带调试端口", "如需壁纸，请退出后重新点 Dock 启动 Codex。");
      }
    }
  }

  // ---- 二、PID 绑定的按需宿主托管规则 ----
  // 规则 A：Codex 主进程存活且已带调试端口
  if (proc && proc.hasPort) {
    codexExitedSince = 0;
    const activePort = proc.port || lastLaunchedPort || preferredPort;
    // 宿主已经为当前 PID 托管在同一端口：完全静默，不再发任何 HTTP 探针到 CDP 端口！
    if (hostedDaemon && hostedCdpPort === activePort && (!hostedForPid || hostedForPid === proc.pid)) {
      hostedForPid = proc.pid;
      return RUNNING_HOSTED_TICK_MS;
    }
    // 换了新 PID 或尚未启动宿主：短连接确认 CDP 就绪后拉起
    if (hostedDaemon && hostedForPid && hostedForPid !== proc.pid) {
      log("info Codex 进程换代（" + hostedForPid + " → " + proc.pid + "），刷新托管宿主");
      await stopHostedDaemon("codex-replaced");
    }
    if (pausedForCodexPid === proc.pid) return RUNNING_HOSTED_TICK_MS;
    if (await cdpAlive(activePort)) {
      await ensureHostedDaemon(activePort, proc.pid);
      return RUNNING_HOSTED_TICK_MS;
    }
    const now = Date.now();
    if (now - lastNoCdpNoteAt > NO_CDP_NOTE_MS) {
      lastNoCdpNoteAt = now;
      log("info 等待 Codex pid=" + proc.pid + " 调试端口 " + activePort + " 就绪");
    }
    return RUNNING_WAIT_CDP_MS;
  }

  // 规则 B：无带端口的 Codex 进程在跑（已退出或仅剩无端口进程）
  if (hostedDaemon) {
    const now = Date.now();
    if (!codexExitedSince) codexExitedSince = now;
    if (now - codexExitedSince >= HOST_EXIT_GRACE_MS) {
      log("info Codex 已退出，关闭托管宿主释放本地端口与连接");
      await stopHostedDaemon("codex-closed");
      codexExitedSince = 0;
      lastLaunchedPort = 0;
    }
    return IDLE_TICK_MS;
  }

  return proc ? RUNNING_HOSTED_TICK_MS : IDLE_TICK_MS;
}

/** 监听 Application Support 目录，Codex 写入 SingletonLock 时零延迟唤醒。 */
function startSingletonWatchers(app) {
  const watchers = [];
  if (!app?.bundle) return watchers;
  for (const dir of candidateSingletonDirs(app.bundle)) {
    if (!existsSync(dir)) continue;
    try {
      const w = fsWatch(dir, (ev, filename) => {
        if (!filename || String(filename).startsWith("Singleton")) {
          wakeNow();
        }
      });
      w.on("error", () => {});
      watchers.push(w);
    } catch {}
  }
  return watchers;
}

async function main() {
  if (process.platform !== "darwin") {
    log("warn 本看守只为 macOS 的 Codex 设计，当前平台 " + process.platform + "，退出");
    return;
  }

  const lock = acquireLock(WATCH_LOCK_PATH, { role: "watch", script: "cwe-watch.mjs" });
  if (!lock.acquired) {
    log("info 已有看门人在运行 pid=" + (lock.owner?.pid || "?") + "，本实例退出");
    return;
  }

  rotate();
  log("info 看门人启动 pid=" + process.pid + "（PID 绑定端口监听 · 单进程托管模式）");

  const watchers = startSingletonWatchers(getAppBinary());

  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    log("info 收到 " + sig + "，正在退出看门人…");
    wakeNow();
    for (const w of watchers) { try { w.close(); } catch {} }
    await stopHostedDaemon("watch-" + sig);
    lock.release();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGUSR1", () => {
    pausedForCodexPid = tracked?.pid || -1;
    stopHostedDaemon("sigusr1").catch(() => {});
  });
  process.once("exit", () => { try { lock.release(); } catch {} });

  while (!stopping) {
    let nextMs = IDLE_TICK_MS;
    try {
      nextMs = await tick();
    } catch (e) {
      log("error tick: " + ((e && e.message) || e));
    }
    if (stopping) break;
    await waitTick(nextMs);
  }
}

main();
