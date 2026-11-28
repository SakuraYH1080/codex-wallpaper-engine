#!/usr/bin/env node
/**
 * bin/cwe-watch.mjs —— 轻量单进程看门人 + 按需托管宿主守护
 *
 * 相比旧版的核心改进：
 *   1. 单进程合并：不再额外 fork/detach 第二个 Node 守护进程；仅在 Codex 带调试端口
 *      运行时在进程内按需托管宿主（startDaemon），Codex 退出后自动关闭 HTTP 与 CDP，
 *      全程最多只占 1 个 Node 进程，且通过 watch.lock + daemon.lock 保证严格单实例。
 *   2. 零 fork 快路径：优先通过 Chromium SingletonLock（readlinkSync）+ fs.watch +
 *      process.kill(pid, 0) 感知 Codex 启停，取代旧版每 500ms 全机 fork /bin/ps
 *      （每小时 7200 次子进程）与 osascript System Events 轮询。
 *   3. 保护 GPT Work 模式 / Computer Use / 后台会话：
 *      · 彻底移除「主窗口不在就杀掉稳定运行中的 Codex」逻辑，不再误杀 Work 模式、
 *        独立浮窗、最小化或 Cmd+W 后仍在后台跑任务的 Codex；
 *      · 重启 Codex 时先用 lstatSync 清理死进程遗留的悬空 SingletonLock，再走 macOS
 *        LaunchServices（/usr/bin/open -a <bundle> --args ...），保留应用自身的 TCC
 *        权限归属（屏幕录制 / 辅助功能 / 自动化 / Work with Apps）、Interactive QoS
 *        与完整用户环境，避免继承 LaunchAgent 的 Background 降频与精简 PATH。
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

// 自适应轮询间隔：
// - Codex 稳定运行时只做零 fork 的 process.kill(pid, 0) 检查，2.5s 一次；
// - Codex 未运行时依靠 fs.watch + SingletonLock 读软链，1.5s 轻巡，10s 才做一次兜底 ps。
const IDLE_TICK_MS = 1500;
const RUNNING_TICK_MS = 2500;
const FALLBACK_PS_MS = 10000;
const APP_CACHE_MS = 60000;
const LAUNCH_WINDOW_SEC = 5;
const SWAP_COOLDOWN_MS = 15000;
const HOST_PROBE_MS = 8000;
const HOST_START_COOLDOWN_MS = 12000;
const HOST_IDLE_CLOSE_MS = 20000;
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

// ---- 配置与可执行文件缓存（按 mtime / TTL，不再每拍重读） ----

let cfgCache = { mtimeMs: -1, value: {} };
function readConfig() {
  try {
    const st = statSync(CONFIG_PATH);
    if (st.mtimeMs === cfgCache.mtimeMs) return cfgCache.value;
    const j = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const val = j && typeof j === "object" ? j : {};
    cfgCache = { mtimeMs: st.mtimeMs, value: val };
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

/** 全机扫描兜底（仅在 SingletonLock 未命中且到达低频间隔时调用）。 */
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
 *   3. 否则每 FALLBACK_PS_MS 才做一次全机 ps 兜底。
 */
let tracked = null; // { pid, hasPort, port, etimeSec, seenAt }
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

async function cdpAlive(port) {
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch { return false; }
}

async function externalHostAlive() {
  const rt = readRuntime();
  if (!rt || rt.pid === process.pid) return false;
  if (!isPidAlive(rt.pid)) return false;
  try {
    const res = await fetch(rt.url + "/wallpaper-engine/status", { signal: AbortSignal.timeout(1200) });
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

// ---- 进程内按需托管宿主（合并成 1 个 Node 进程） ----

let hostedDaemon = null;
let hostedCdpPort = 0;
let cdpMissingSince = 0;
let pausedForCodexPid = 0;
let lastHostStartAt = 0;
let lastHostProbeAt = 0;
let lastNoCdpNoteAt = 0;

async function ensureHostedDaemon(port, codexPid) {
  if (hostedDaemon) {
    if (hostedCdpPort !== port) {
      log("info CDP 端口变化（" + hostedCdpPort + " → " + port + "），重建托管宿主");
      await stopHostedDaemon("port-changed");
    } else {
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
        }
        if (reason === "http-shutdown") {
          pausedForCodexPid = tracked?.pid || codexPid || -1;
          log("info 收到手动停止请求，已关闭托管宿主（本轮 Codex 会话内不再自动拉起）");
        }
      },
    });
    hostedDaemon = d;
    hostedCdpPort = d.cdpPort || port;
    cdpMissingSince = 0;
    log("info 已在进程内启动托管宿主 " + d.url + "（CDP " + hostedCdpPort + "）");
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

async function stopHostedDaemon(reason = "codex-idle") {
  const d = hostedDaemon;
  if (!d) return;
  hostedDaemon = null;
  hostedCdpPort = 0;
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

  // 如果 Codex 换了新 PID，解除上一次 cwe stop 的暂停标记
  if (pausedForCodexPid && proc && proc.pid !== pausedForCodexPid) {
    pausedForCodexPid = 0;
  }
  if (pausedForCodexPid && !proc) {
    pausedForCodexPid = 0;
  }

  // ---- 一、刚通过 Dock 启动且无调试端口 → 温和退出并用 LaunchServices 带端口重开 ----
  if (autoRelaunch && app?.bundle && proc && !proc.hasPort) {
    const ageSec = proc.etimeSec;
    if (ageSec !== null && ageSec <= LAUNCH_WINDOW_SEC) {
      const now = Date.now();
      if (now - lastSwapAt >= SWAP_COOLDOWN_MS) {
        lastSwapAt = now;
        log("info 发现刚启动的 Codex pid=" + proc.pid + "（" + proc.etime + "）无调试端口，温和退出并通过 LaunchServices 带端口重开");
        if (await gracefulQuit(app.bundle, proc.pid, GRACEFUL_QUIT_MS)) {
          tracked = null;
          const single = clearStaleSingleton(app.bundle);
          log("info 单例自检: " + single);
          const pick = await pickCdpPort(preferredPort);
          const launchPort = pick.port;
          const launched = launchCodexApp(app, launchPort, { log });
          if (launched.ok) {
            log("info 已通过 " + launched.method + " 以 --remote-debugging-port=" + launchPort + " 启动 Codex");
            // 等待新进程与 CDP 就绪（仅在本次重开后等待，不干涉已稳定运行的会话）
            const deadline = Date.now() + LAUNCH_WINDOW_WAIT_MS;
            let ready = false;
            while (!stopping && Date.now() < deadline) {
              if (await cdpAlive(launchPort)) { ready = true; break; }
              await sleep(500);
            }
            if (ready) {
              log("info 新实例 CDP 端口 " + launchPort + " 已就绪");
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

  // ---- 二、按需托管宿主守护（有 CDP 才运行，无 CDP 自动释放） ----
  const activePort = (proc && proc.hasPort && proc.port) ? proc.port : preferredPort;
  const now = Date.now();
  if (now - lastHostProbeAt >= HOST_PROBE_MS || (proc?.hasPort && !hostedDaemon)) {
    lastHostProbeAt = now;
    const hasCdp = await cdpAlive(activePort);
    if (hasCdp) {
      cdpMissingSince = 0;
      await ensureHostedDaemon(activePort, proc?.pid || 0);
    } else {
      if (hostedDaemon) {
        if (!cdpMissingSince) cdpMissingSince = now;
        if (now - cdpMissingSince >= HOST_IDLE_CLOSE_MS) {
          log("info 调试端口 " + activePort + " 已关闭超过 " + Math.round(HOST_IDLE_CLOSE_MS / 1000) + "s，自动关闭托管宿主释放资源");
          await stopHostedDaemon("codex-closed");
          cdpMissingSince = 0;
        }
      } else if (proc?.hasPort && now - lastNoCdpNoteAt > NO_CDP_NOTE_MS) {
        lastNoCdpNoteAt = now;
        log("info 等待 Codex 调试端口 " + activePort + " 就绪");
      }
    }
  }

  return proc ? RUNNING_TICK_MS : IDLE_TICK_MS;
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
  log("info 看门人启动 pid=" + process.pid + "（单进程按需托管模式）");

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
