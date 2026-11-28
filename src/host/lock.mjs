/**
 * src/host/lock.mjs —— 进程单实例锁、Chromium 单例清理与安全的 macOS 启动器
 *
 * 解决三类核心问题：
 *   1. 原子单实例锁（O_CREAT | O_EXCL）：消除 cwe start / cwe-watch / MCP 并发拉起
 *      多个宿主或看门人导致的多余进程与孤儿进程。
 *   2. Chromium SingletonLock 是悬空软链（指向 hostname-pid，不是真实文件）：
 *      Node 的 existsSync() 会 follow symlink 并恒返回 false，必须用 lstatSync()
 *      才能真正读出并清理已死进程遗留的单例文件。
 *   3. macOS 下从 Background LaunchAgent 直接 spawn(app.bin) 会让 ChatGPT/Codex 继承
 *      Background QoS、受限 PATH 并破坏 TCC Responsible Process（导致 GPT Work 模式 /
 *      Computer Use / Work with Apps 权限或环境失效）。正常无 --profile 场景必须经
 *      LaunchServices（/usr/bin/open -a <bundle> --args ...）启动。
 */

import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

/** 检查 pid 是否仍然存活（纯系统调用，不 fork 子进程）。 */
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // EPERM 说明进程存在但无权发信号，仍视为存活
    return !!(e && e.code === "EPERM");
  }
}

/** 仅查询单个 pid 的命令行（比全机 ps -Ao 轻得多；失败返回空串）。 */
export function pidCommand(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return "";
  if (process.platform === "win32") return "";
  try {
    return execFileSync("/bin/ps", ["-p", String(n), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return "";
  }
}

/** 仅查询单个 pid 的 etime 与命令行。 */
export function pidStat(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || process.platform === "win32") return null;
  try {
    const out = execFileSync("/bin/ps", ["-p", String(n), "-o", "pid=,etime=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    const m = /^(\d+)\s+(\S+)\s+(.*)$/.exec(out);
    if (!m) return null;
    return { pid: Number(m[1]), etime: m[2], command: m[3] };
  } catch {
    return null;
  }
}

/** 读取锁文件内容（JSON），失败返回 null。 */
export function readLock(lockPath) {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/**
 * 判断锁持有者是否仍有效：
 *   - pid 必须存活；
 *   - 若锁记录了 script 且在 POSIX 上能查到命令行，验证命令行仍包含该脚本名，
 *     避免系统复用 pid 后永久误判锁被占用。
 */
function isLockOwnerAlive(owner) {
  if (!owner || !isPidAlive(owner.pid)) return false;
  if (owner.pid === process.pid) return true;
  if (owner.script && process.platform !== "win32") {
    const cmd = pidCommand(owner.pid);
    if (cmd && !cmd.includes(owner.script)) return false;
  }
  return true;
}

/**
 * 原子获取文件锁。
 * 返回 { acquired: true, owner, release } 或 { acquired: false, owner }。
 */
export function acquireLock(lockPath, { role = "daemon", script = "", extra = null } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = {
    pid: process.pid,
    role,
    script,
    startedAt: Date.now(),
    ...(extra && typeof extra === "object" ? extra : {}),
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify(payload, null, 2) + "\n", 0, "utf8");
      } finally {
        closeSync(fd);
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        releaseLock(lockPath, process.pid);
      };
      return { acquired: true, owner: payload, release };
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      const existing = readLock(lockPath);
      if (existing && isLockOwnerAlive(existing)) {
        return { acquired: false, owner: existing };
      }
      // 锁为空（并发刚创建尚未写完）时短暂让步一次，避免删掉正在写入的新锁
      if (!existing) {
        try {
          const st = lstatSync(lockPath);
          if (Date.now() - st.mtimeMs < 1500 && attempt < 2) {
            const waitUntil = Date.now() + 80;
            while (Date.now() < waitUntil) { /* short spin for concurrent wx write */ }
            continue;
          }
        } catch {
          continue;
        }
      }
      // 陈旧锁：删除后重试原子抢占
      try { unlinkSync(lockPath); } catch {}
    }
  }
  const owner = readLock(lockPath);
  return { acquired: false, owner };
}

/** 仅当锁仍属于 expectedPid 时释放，避免误删新实例刚建立的锁。 */
export function releaseLock(lockPath, expectedPid = process.pid) {
  try {
    const cur = readLock(lockPath);
    if (cur && cur.pid && Number(cur.pid) !== Number(expectedPid)) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 列出本机正在运行的指定 Node 脚本进程（严格匹配首个 token 为 node 且包含目标脚本）。
 * 不会把包住命令的 shell（zsh -c "... cwe.mjs ..."）误算进来。
 */
export function findNodeProcesses(scriptBasename, { argMatch = null, excludePid = process.pid } = {}) {
  const out = [];
  if (process.platform === "win32") return out;
  let ps = "";
  try {
    ps = execFileSync("/bin/ps", ["-Ao", "pid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
      timeout: 3000,
    });
  } catch {
    return out;
  }
  const scriptRe = new RegExp("(?:^|[\\/])" + scriptBasename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$");
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (excludePid && pid === excludePid) continue;
    const argv = m[2].trim().split(/\s+/);
    if (argv.length < 2) continue;
    const exe = argv[0];
    if (!/(?:^|\/)node(\d+)?$/.test(exe)) continue;
    const scriptIdx = argv.findIndex((tok, i) => i > 0 && scriptRe.test(tok));
    if (scriptIdx < 0) continue;
    const args = argv.slice(scriptIdx + 1);
    if (argMatch && !argMatch(args, argv[scriptIdx])) continue;
    out.push({ pid, script: argv[scriptIdx], args, command: m[2].trim() });
  }
  return out;
}

/** 用 lstatSync 判断路径本身（含悬空软链）是否存在。 */
export function pathEntryExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** 候选 Chromium 用户数据目录（ChatGPT.app 的数据目录名实际是 Codex）。 */
export function candidateSingletonDirs(bundle, { supportDir = join(homedir(), "Library", "Application Support") } = {}) {
  const base = String(bundle || "").split("/").pop().replace(/\.app$/i, "");
  const names = [];
  for (const n of ["Codex", base, "com.openai.codex", "com.openai.chat"]) {
    if (n && !names.includes(n)) names.push(n);
  }
  return names.map((n) => join(supportDir, n));
}

/** 找到包含 SingletonLock（含悬空软链）的用户数据目录。 */
export function findSingletonDir(bundle, opts = {}) {
  for (const dir of candidateSingletonDirs(bundle, opts)) {
    if (pathEntryExists(join(dir, "SingletonLock"))) return dir;
  }
  return null;
}

/**
 * 零 fork 读取当前 Chromium SingletonLock 指向的 PID。
 * 返回 { dir, pid, alive, target } 或 null。
 */
export function readSingletonInfo(bundle, opts = {}) {
  const dir = findSingletonDir(bundle, opts);
  if (!dir) return null;
  const lock = join(dir, "SingletonLock");
  let target = "";
  try {
    target = readlinkSync(lock);
  } catch {
    return { dir, pid: 0, alive: false, target: "" };
  }
  const m = /-(\d+)$/.exec(String(target));
  const pid = m ? Number(m[1]) : 0;
  return { dir, pid, alive: pid > 0 ? isPidAlive(pid) : false, target };
}

/**
 * 清理已死 Chromium 进程遗留的 SingletonLock / SingletonSocket / SingletonCookie。
 *
 * 关键修复：这些文件全是悬空符号链接，existsSync() 恒返回 false；
 * 必须用 lstatSync() 才能检测并清理。活着的实例绝不碰。
 */
export function clearStaleSingleton(bundle, opts = {}) {
  const info = readSingletonInfo(bundle, opts);
  if (!info) return "no-lock";
  if (info.pid > 0 && info.alive) return "alive:" + info.pid;
  let removed = 0;
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const fp = join(info.dir, f);
    if (pathEntryExists(fp)) {
      try {
        unlinkSync(fp);
        removed += 1;
      } catch {}
    }
  }
  return "cleared:" + removed + (info.pid ? " (stale pid " + info.pid + ")" : "");
}

/**
 * 安全启动 Codex / ChatGPT 桌面端并附带 --remote-debugging-port。
 *
 * macOS 上优先走 /usr/bin/open -a <bundle> --args ...（不带 -n）：
 *   · 经 LaunchServices 启动，应用保持自己的 TCC Responsible Process
 *     （屏幕录制 / 辅助功能 / 自动化 / Work with Apps / Computer Use 不失效）；
 *   · 不继承 LaunchAgent 的 ProcessType=Background 降频与精简 PATH；
 *   · URL Scheme（OAuth 回调）与 Dock 窗口激活均正常。
 * 指定 --profile（独立用户目录）或非 macOS 时直接 spawn 二进制。
 */
export function launchCodexApp(app, port, { profile = null, log = () => {} } = {}) {
  const debugArg = "--remote-debugging-port=" + String(port);
  const useOpen = process.platform === "darwin" && app?.bundle && !(profile && profile !== true);

  if (useOpen) {
    try {
      const child = spawn("/usr/bin/open", ["-a", app.bundle, "--args", debugArg], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", (e) => log("error open -a 启动失败: " + ((e && e.message) || e)));
      child.unref();
      return { ok: true, method: "launchservices", pid: child.pid || null };
    } catch (e) {
      log("warn open -a 启动异常，回退直启: " + ((e && e.message) || e));
    }
  }

  try {
    const args = [debugArg];
    if (profile && profile !== true) args.push("--user-data-dir=" + resolve(String(profile)));
    const child = spawn(app.bin, args, { detached: true, stdio: "ignore" });
    child.once("error", (e) => log("error 直启 Codex 失败: " + ((e && e.message) || e)));
    child.unref();
    return { ok: true, method: "direct", pid: child.pid || null };
  } catch (e) {
    log("error 直启 Codex 失败: " + ((e && e.message) || e));
    return { ok: false, method: "direct", error: (e && e.message) || String(e) };
  }
}
