/** 将最新配置同步到 Codex 主窗口的当前文档。 */
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MAIN_URL, isMainUrl, mainWindowExpression, probePort, connectMain, listPages, sleep } from "./cdp.mjs";

const INJECT_DIR = fileURLToPath(new URL("../inject/", import.meta.url));

/**
 * 注入源码按需读取，不缓存成模块常量。
 *
 * 曾经的写法是在模块加载期 readFileSync 一次 —— 于是「改了 panel.js 却不生效」成了常客：
 * 守护进程早就起来了，源码还停在它启动那一刻。改成惰性读 + 按 mtime 缓存，
 * 改完盘只需 bump 两个脚本里的 VERSION（页面内幂等分支靠它），不必重启守护。
 */
const srcCache = new Map();
function readInject(name) {
  const p = INJECT_DIR + name;
  let st;
  try {
    st = statSync(p);
  } catch (e) {
    throw new Error("注入源码缺失：" + p);
  }
  const hit = srcCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.src;
  const src = readFileSync(p, "utf8");
  srcCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, src });
  return src;
}
export function runtimeExpression(payload) {
  return "(" + readInject("runtime.js") + ")(" + JSON.stringify(payload) + ")";
}

async function probeHost(url) {
  if (!document.body || document.readyState === "loading") return "waiting-for-document";
  const origin = new URL(url).origin;
  const listener = new AbortController();
  const violation = new Promise((resolve) => {
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective === "connect-src" &&
          (event.blockedURI === origin || event.blockedURI.startsWith(origin + "/"))) resolve("csp-blocked");
    }, { signal: listener.signal });
  });
  let timer;
  try {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(2000) });
    return response.ok ? "ready" : "host-unreachable";
  } catch {
    // CSP 事件在 fetch 拒绝后派送，等它一拍。端口、CORS 等错误不会触发重载。
    return await Promise.race([violation, new Promise((resolve) => {
      timer = setTimeout(() => resolve("host-unreachable"), 200);
    })]);
  } finally {
    listener.abort();
    clearTimeout(timer);
  }
}

export function createInjector({
  port = 9333,
  mainUrl = MAIN_URL,
  log = () => {},
  bypassCsp = true,
  allowReload = true,
  onState = null,
  onConnect = null,
  onDisconnect = null,
  // 看门狗基础周期。生产默认 10s，稳定后自适应降频（可见 30s / 后台隐藏 90s）；
  // 回归测试传 < 1000ms 时自动关闭自适应降频，保证确定性快速验证。
  watchIntervalMs = 10000,
  adaptiveWatch = watchIntervalMs >= 1000,
  visibleWatchMs = Math.max(watchIntervalMs, 30000),
  hiddenWatchMs = Math.max(watchIntervalMs, 90000),
  // 真实 Codex (app://) 启动后需等待 early-bootstrap / app-server RPC 握手完成，
  // 过早触发 Page.reload 会打断 bootstrap-import-main 导致主进程启动失败；
  // 超过 maxReloadAgeMs 的长驻窗口（如休眠唤醒后正在使用 GPT Work）绝不突袭刷新。
  reloadSettleMs = String(mainUrl || "").startsWith("app://") ? 4500 : 0,
  maxReloadAgeMs = String(mainUrl || "").startsWith("app://") ? 120000 : Infinity,
} = {}) {
  // 宿主使用固定的 Codex 主窗口 URL。测试传入独立的本机页面。
  const onMain = mainWindowExpression(mainUrl);
  const inMain = (expression) => "(" + onMain + ") ? (" + expression + ") : null";
  let session = null;
  let stopped = false;
  let connecting = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let connectionEpoch = 0;
  let lastPayload = null;
  let lastReason = "apply";
  let watchTimer = null;
  let watchScheduledAt = 0;
  let watchScheduledDelay = 0;
  // 每个主窗口 target 至多因 CSP 重载一次，避免切换 Work 模式 / 路由时反复刷新页面。
  const reloadAttempts = new Set();
  const hasReloaded = (id) => reloadAttempts.has(id);

  const state = {
    port, connected: false, targetUrl: null, injected: false,
    cspBypassed: false, reloadedForCsp: false, visibilityForced: false,
    applyCount: 0, lastAppliedAt: 0, lastError: null,
    retryAttempt: 0, nextRetryIn: 0,
    pageVisibility: "visible", watchDelayMs: watchIntervalMs,
  };

  function pushState() {
    state.connected = !!session;
    state.injected = state.connected && !!state.lastAppliedAt;
    try { onState?.({ ...state }); } catch {}
  }

  function isCurrent(s, doc = s.doc) {
    return session === s && s.doc === doc && s.main;
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    // 指数退避：600ms → 1.2s → 2.4s → 4.8s → 9.6s → 10s，
    // Codex 关闭或切换期间不再每 600ms 持续空打 loopback 端口。
    const delay = Math.min(10000, 600 * Math.pow(2, Math.min(reconnectAttempt, 4)));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      tryConnect();
    }, delay);
  }

  function tryConnect() {
    if (stopped || session) return;
    if (!connecting) {
      connecting = connectOnce(++connectionEpoch).catch((e) => {
        if (stopped) return;
        if (reconnectAttempt <= 1 || reconnectAttempt % 10 === 0) {
          log("warn", "连不上主窗口: " + e.message);
        }
        scheduleReconnect();
      }).finally(() => { connecting = null; });
    }
    return connecting;
  }

  async function connectOnce(epoch) {
    if (!await probePort(port, { timeoutMs: 800 })) {
      scheduleReconnect();
      return;
    }
    const { cdp, target } = await connectMain(port, { match: mainUrl, timeoutMs: 8000 });
    if (stopped || epoch !== connectionEpoch) {
      cdp.close();
      return;
    }
    const s = {
      cdp, target, doc: 0, main: true, readyDoc: null, reloadingDoc: null,
      appliedDoc: null, appliedPayload: null, panelSource: null, work: null,
      retryTimer: null, retryAttempt: 0, timeOrigin: null, videoDoc: null, reloadAt: 0,
      staleTicks: 0, visibility: "visible", stableTicks: 0, skippedOldReload: false,
    };
    session = s;
    reconnectAttempt = 0;
    state.targetUrl = mainUrl;
    state.lastAppliedAt = 0;
    state.lastError = null;
    state.visibilityForced = false;
    state.reloadedForCsp = hasReloaded(target.id);
    state.cspBypassed = false;

    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (session !== s || !frame || frame.parentId) return;
      clearRetry(s);
      s.doc++;
      s.main = isMainUrl(frame.url, mainUrl);
      s.panelSource = null;
      state.targetUrl = s.main ? mainUrl : null;
      state.lastAppliedAt = 0;
      state.lastError = null;
      state.visibilityForced = false;
      pushState();
      if (s.main) flush(s);
      else cdp.close();
    });
    cdp.on("Page.domContentEventFired", () => {
      if (!isCurrent(s) || s.readyDoc === s.doc || s.reloadingDoc === s.doc) return;
      clearRetry(s);
      s.appliedDoc = null;
      flush(s);
    });
    cdp.ws.addEventListener("close", () => {
      if (session !== s) return;
      clearRetry(s);
      session = null;
      state.targetUrl = null;
      state.lastAppliedAt = 0;
      pushState();
      try { onDisconnect?.(); } catch {}
      scheduleReconnect();
    });

    try {
      await cdp.send("Page.enable", {}, 5000);
    } catch (e) {
      cdp.close();
      throw e;
    }
    if (session !== s) return;
    log("info", "已连上 Codex 主窗口");
    pushState();
    try { onConnect?.(); } catch {}
    await flush(s);
  }

  async function prepareDocument(s, doc, base) {
    const { cdp, target } = s;
    if (s.reloadingDoc === doc) {
      // 重载若迟迟不带出新文档，说明这次 Page.reload 没生效（事件丢了或被拦）。
      // 一直返回 reloading 会让上层永远等下去 —— 超时后清标记，走正常探测。
      if (Date.now() - s.reloadAt < 10000) return "reloading";
      s.reloadingDoc = null;
      s.reloadAt = 0;
    }
    if (!base || !bypassCsp) {
      const ready = await cdp.eval(inMain("!!document.body && document.readyState !== 'loading'"), { timeoutMs: 5000 });
      return ready ? "ready" : "waiting-for-document";
    }

    const url = new URL("/wallpaper-engine/status", base);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return "invalid-host";
    const health = await cdp.eval(inMain("(" + probeHost.toString() + ")(" + JSON.stringify(url.href) + ")"), { timeoutMs: 12000 });
    if (!isCurrent(s, doc) || health !== "csp-blocked") return health || "waiting-for-document";
    if (!allowReload || reloadAttempts.has(target.id)) return health;

    // 启动稳定闸门 + 长驻会话保护：
    // 1. Codex 刚启动的 1~3 秒内正处于 early-bootstrap / app-server RPC 握手，此时 Page.reload
    //    会直接触发 "RPC session was shut down by disposing the main stub" 导致启动失败；
    // 2. 运行已超过 maxReloadAgeMs 的窗口（如休眠唤醒后正在跑 GPT Work）绝不突袭刷新。
    if (reloadSettleMs > 0 || Number.isFinite(maxReloadAgeMs)) {
      const boot = await cdp.eval(
        inMain("({ready:document.readyState,age:performance.now(),shell:!!document.querySelector('#root [data-app-shell-main-surface],#root main[class*=\"MainContentSurface-\"],#root > div > main.bg-surface')})"),
        { timeoutMs: 4000 }
      );
      if (!isCurrent(s, doc)) return "waiting-for-document";
      if (!boot) return "waiting-for-bootstrap";
      if (Number.isFinite(maxReloadAgeMs) && typeof boot.age === "number" && boot.age > maxReloadAgeMs) {
        if (!s.skippedOldReload) {
          s.skippedOldReload = true;
          log("warn", "主窗口已运行 " + Math.round(boot.age / 1000) + "s，为保护当前会话与 Work 模式不触发 CSP 重载");
        }
        return "csp-reload-skipped";
      }
      if (reloadSettleMs > 0 && (boot.ready !== "complete" || !boot.shell || (typeof boot.age === "number" && boot.age < reloadSettleMs))) {
        return "waiting-for-bootstrap";
      }
    }

    const tree = await cdp.send("Page.getFrameTree", {}, 5000);
    const frame = tree.frameTree?.frame;
    if (!isCurrent(s, doc) || !isMainUrl(frame?.url, mainUrl) || !frame.loaderId) return "waiting-for-document";

    await cdp.send("Page.setBypassCSP", { enabled: true }, 5000);
    if (!isCurrent(s, doc) || !lastPayload) return "waiting-for-document";
    state.cspBypassed = true;
    state.reloadedForCsp = true;
    reloadAttempts.add(target.id);
    s.reloadingDoc = doc;
    s.reloadAt = Date.now();
    log("info", "当前文档的 CSP 拦截宿主，重新加载主窗口一次");
    try {
      await cdp.send("Page.reload", { ignoreCache: false, loaderId: frame.loaderId }, 10000);
    } catch (e) {
      s.reloadingDoc = null;
      throw e;
    }
    return "reloading";
  }

  async function ensureVideoActive(s, doc) {
    if (s.videoDoc === doc) return;
    s.videoDoc = doc;
    // 仅当窗口处于后台隐藏态时恢复媒体生命周期，绝不长期伪造窗口焦点
    // （Emulation.setFocusEmulationEnabled 会干扰 Electron 焦点切换与 GPT Work 模式）。
    try {
      const vis = await s.cdp.eval(inMain("document.visibilityState"), { timeoutMs: 3000 });
      if (!isCurrent(s, doc) || vis === "visible") return;
      await s.cdp.send("Page.setWebLifecycleState", { state: "active" }, 5000);
      if (isCurrent(s, doc)) state.visibilityForced = true;
    } catch (e) {
      log("warn", "视频可见性命令不可用: " + e.message);
    }
  }

  async function ensurePanel(s = session, doc = s?.doc) {
    if (!s || !isCurrent(s, doc)) return { ok: false };
    try {
      const src = readInject("panel.js");
      if (s.panelSource === src) return { ok: true, reused: true };
      const ready = await s.cdp.eval("if (" + onMain + ") {\n" + src + "\nBoolean(window.__CWE?.panel);\n}",
        { awaitPromise: false, timeoutMs: 10000 });
      if (!ready || !isCurrent(s, doc)) return { ok: false };
      s.panelSource = src;
      return { ok: true };
    } catch (e) {
      if (isCurrent(s, doc)) {
        state.lastError = "panel: " + e.message.slice(0, 300);
        log("warn", state.lastError);
      }
      return { ok: false };
    }
  }

  // 一条 CDP 会话上只跑一个同步循环。页面换文档时旧结果立即失效。
  function flush(s) {
    if (!s || !isCurrent(s) || !lastPayload) return Promise.resolve({ ok: false, reason: "not-ready" });
    if (!s.work) s.work = sync(s).finally(() => { s.work = null; });
    return s.work;
  }

  /**
   * CDP 会话僵死：target 被销毁（Codex 换代）、但 WebSocket 不派发 close 事件。
   *
   * 这种会话上任何 eval 都只会超时；而 watchTick 的 catch 过去直接 return，
   * session 永远指着死会话，retryTimer 链在原地空转 —— 宿主进程活着、HTTP /status
   * 也正常，看门人只看 /status 不会重启它。真机表现：插件彻底停摆，必须手动重启宿主
   * （2026-11-23 12:45–12:53 实际发生）。
   * 所以连续 STALE_TICKS 次无响应就主动丢掉这个会话、重连。
   */
  const STALE_TICKS = 3;

  function dropStaleSession(s, why) {
    if (session !== s) return;
    log("warn", "CDP 会话已失效（" + why + "），丢掉重连");
    clearRetry(s);
    session = null;
    state.targetUrl = null;
    state.lastAppliedAt = 0;
    state.lastError = why;
    try { s.cdp.close(); } catch {}
    pushState();
    try { onDisconnect?.(); } catch {}
    scheduleReconnect();
  }

  function staleLimitFor(s) {
    return (adaptiveWatch && s && s.visibility === "hidden") ? 5 : STALE_TICKS;
  }

  function markStale(s) {
    s.staleTicks = (s.staleTicks || 0) + 1;
    s.stableTicks = 0;
    if (s.staleTicks >= staleLimitFor(s)) dropStaleSession(s, "连续 " + s.staleTicks + " 次无响应");
  }

  function clearRetry(s) {
    if (!s) return;
    clearTimeout(s.retryTimer);
    s.retryTimer = null;
    s.retryAttempt = 0;
    state.retryAttempt = 0;
    state.nextRetryIn = 0;
  }

  /**
   * 失败不再是一次性的终点。
   *
   * 旧实现在循环体第一行就把 appliedDoc 记成当前文档，于是 ready 失败走 continue 后
   * while 条件立刻不成立 —— 没有重试、没有第二次机会。再触发只靠
   * frameNavigated / domContentEventFired，而失败往往发生在文档加载完成之后，
   * 两个事件永不重现：页面只要在 Codex 启动那一刻抖一下，就永久停在 host-unreachable
   * （实测一次停摆 8 小时，直到手动 POST apply 才恢复）。
   *
   * 现在：成功才记账，失败按 0.8s → 1.6 → 3.2 → 6.4 → 12s 退避重试；
   * 另有 10s 看门狗兜底，任何一条路径把状态卡住都会被重新推一轮。
   */
  function scheduleRetry(s, doc, reason) {
    if (stopped || session !== s) return;
    if (s.retryTimer) return;
    const attempt = ++s.retryAttempt;
    const delay = Math.min(12000, 800 * Math.pow(2, Math.min(attempt - 1, 4)));
    state.retryAttempt = attempt;
    state.nextRetryIn = delay;
    if (attempt === 1 || attempt % 5 === 0) {
      log("info", "注入未完成(" + reason + ")，" + (delay / 1000).toFixed(1) + "s 后重试（第 " + attempt + " 次）");
    }
    s.retryTimer = setTimeout(() => {
      s.retryTimer = null;
      if (stopped || session !== s || s.doc !== doc) return;
      // 清掉记账，让 sync 重新走一整轮：探测文档 → 注入运行时 → 装面板。
      s.appliedDoc = null;
      s.readyDoc = null;
      s.panelSource = null;
      flush(s);
    }, delay);
  }

  function nextWatchDelay() {
    if (!adaptiveWatch) return watchIntervalMs;
    const s = session;
    if (!s || !state.injected) return watchIntervalMs;
    if (s.visibility === "hidden" && s.stableTicks >= 1) return hiddenWatchMs;
    if (s.stableTicks >= 2) return visibleWatchMs;
    return watchIntervalMs;
  }

  function scheduleWatch(explicitDelay = null) {
    if (stopped) return;
    clearTimeout(watchTimer);
    const delay = explicitDelay !== null ? explicitDelay : nextWatchDelay();
    state.watchDelayMs = delay;
    watchScheduledAt = Date.now();
    watchScheduledDelay = delay;
    watchTimer = setTimeout(async () => {
      watchTimer = null;
      if (stopped) return;
      // 休眠 / App Nap 唤醒检测：墙钟跳变超过预期 15s 以上说明系统刚恢复，
      // 先清零僵死计数并给 Codex 6s 喘息恢复网络与 Work 执行器，再轻探一次。
      const wallElapsed = watchScheduledAt ? Date.now() - watchScheduledAt : delay;
      if (adaptiveWatch && watchScheduledDelay > 0 && wallElapsed > watchScheduledDelay + 15000) {
        if (session) {
          session.staleTicks = 0;
          session.stableTicks = 0;
        }
        log("info", "检测到系统休眠或挂起恢复（间隔 " + Math.round(wallElapsed / 1000) + "s），延后 6s 恢复检测");
        scheduleWatch(6000);
        return;
      }
      try { await watchTick(); } catch {}
      scheduleWatch();
    }, delay);
  }

  // 看门狗：单次合并 RPC 同时探测 timeOrigin、运行时存活与页面可见性，后台隐藏态自动降频减负。
  async function watchTick() {
    const s = session;
    if (stopped || !s || s.work) return;
    const evalTimeout = (adaptiveWatch && s.visibility === "hidden") ? 8000 : 3000;
    let probe = null;
    try {
      probe = await s.cdp.eval(
        inMain("({o:performance.timeOrigin,a:!!(window.__CWE&&window.__CWE.version),v:document.visibilityState})"),
        { timeoutMs: evalTimeout }
      );
      s.staleTicks = 0;
    } catch {
      markStale(s);
      return;
    }
    if (stopped || session !== s || !isCurrent(s)) return;
    const origin = (probe && typeof probe === "object") ? probe.o : probe;
    const alive = (probe && typeof probe === "object") ? probe.a === true : true;
    const vis = (probe && typeof probe === "object" && typeof probe.v === "string") ? probe.v : s.visibility;
    s.visibility = vis;
    state.pageVisibility = vis;
    if (typeof origin === "number" && origin > 0 && origin !== s.timeOrigin) {
      const first = s.timeOrigin === null;
      s.timeOrigin = origin;
      // 页面被重新加载过，但 frameNavigated 没到手：当成新文档重新来一遍。
      if (!first && s.appliedDoc !== null) {
        s.doc++;
        s.readyDoc = null;
        s.reloadingDoc = null;
        s.reloadAt = 0;
        s.panelSource = null;
        s.appliedDoc = null;
        s.videoDoc = null;
        s.stableTicks = 0;
        log("info", "检测到主窗口已重新加载，重新注入");
      }
    }
    if (!lastPayload) return;
    if (alive !== true) {
      const wasApplied = s.appliedDoc !== null || !!state.lastAppliedAt;
      s.appliedDoc = null;
      s.readyDoc = null;
      s.panelSource = null;
      s.stableTicks = 0;
      state.lastAppliedAt = 0;
      if (wasApplied) log("info", "主窗口里找不到运行时（页面被重载或清空过），重新注入一次");
    } else if (s.appliedDoc === s.doc && s.appliedPayload === lastPayload && state.lastAppliedAt) {
      s.stableTicks = Math.min(100, (s.stableTicks || 0) + 1);
    }
    if (s.retryTimer) return;
    if (s.appliedDoc !== s.doc || s.appliedPayload !== lastPayload || !state.lastAppliedAt) flush(s);
  }

  async function sync(s) {
    let out;
    while (isCurrent(s) && lastPayload && (s.appliedDoc !== s.doc || s.appliedPayload !== lastPayload)) {
      const doc = s.doc;
      const payload = lastPayload;
      try {
        if (s.readyDoc !== doc) {
          const ready = await prepareDocument(s, doc, payload.base);
          if (!isCurrent(s, doc)) continue;
          if (ready !== "ready") {
            out = { ok: false, reason: ready };
            const quiet = ready === "reloading" || ready === "waiting-for-document" || ready === "waiting-for-bootstrap";
            state.lastError = quiet ? null : ready;
            if (state.lastError && s.retryAttempt === 0) log("warn", "主窗口暂未注入: " + ready);
            // reloading 交给重载后的 frameNavigated 接力；长驻窗口跳过重载后不再死循环刷屏。
            if (ready !== "reloading" && ready !== "csp-reload-skipped") scheduleRetry(s, doc, ready);
            pushState();
            return out;
          }
          s.readyDoc = doc;
        }
        if (payload.enabled !== false && payload.wallpaper?.kind === "video") await ensureVideoActive(s, doc);
        else s.videoDoc = null;
        if (!isCurrent(s, doc) || payload !== lastPayload) continue;
        out = await s.cdp.eval(inMain(runtimeExpression(payload)), { timeoutMs: 12000 });
        if (!isCurrent(s, doc)) continue;
        if (!out?.ok) throw new Error(out?.error || "运行时未就绪");
        if (out.installed) s.panelSource = null;
        const panel = await ensurePanel(s, doc);
        if (!isCurrent(s, doc)) continue;
        if (!panel.ok) throw new Error("panel-not-ready");
        const now = Date.now();
        out = { ...out, ok: true, panel: panel.reused ? "reused" : "injected", at: now };
        state.applyCount++;
        state.lastAppliedAt = now;
        state.lastError = null;
        clearRetry(s);
        // 成功才记账 —— 这是整个自愈的前提。
        s.appliedDoc = doc;
        s.appliedPayload = payload;
      } catch (e) {
        if (!isCurrent(s, doc)) continue;
        // 传输层超时 = 这条 CDP 会话可能已经废了。只靠 watchTick 兜不住：
        // retryTimer 挂着的时候 watchTick 每轮都被挡在门外，退避链可以在死会话上空转到底。
        if (/cdp timeout|cdp socket closed|Target closed|Not attached/i.test(String(e.message || e))) markStale(s);
        state.lastError = String(e.message || e).slice(0, 400);
        out = { ok: false, error: state.lastError };
        if (s.retryAttempt === 0) log("warn", "注入失败(" + lastReason + "): " + state.lastError);
        scheduleRetry(s, doc, "inject");
        pushState();
        return out;
      }
      pushState();
    }
    return out || { ok: false, reason: "not-ready" };
  }

  function apply(payload, { reason = "apply" } = {}) {
    lastPayload = payload;
    lastReason = reason;
    const s = session;
    if (!s) {
      // 用户主动触发设置/应用时立即尝试重连，不干等退避计时
      if (!stopped && !connecting) {
        reconnectAttempt = 0;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        tryConnect();
      }
      return Promise.resolve({ ok: false, reason: "not-connected" });
    }
    // 只有显式手动重推（event:apply）或文档尚未应用时才清空 readyDoc / panelSource；
    // 常规滑块/设置变动直接复用已就绪文档与面板，避免每次拖动都重复探测 CSP 并重 eval 85KB panel.js。
    if (reason === "event:apply" || s.appliedDoc !== s.doc) {
      s.appliedDoc = null;
      s.readyDoc = null;
      s.panelSource = null;
      if (reason === "event:apply") { s.reloadingDoc = null; s.reloadAt = 0; }
      state.lastAppliedAt = 0;
    }
    return flush(s);
  }

  async function uninstall() {
    lastPayload = null;
    const s = session;
    if (!s || !isCurrent(s)) return { ok: false };
    try {
      const out = await s.cdp.eval(inMain("window.__CWE?.unmount() || {ok:true,absent:true}"), { timeoutMs: 3000 });
      state.visibilityForced = false;
      s.videoDoc = null;
      if (session === s) {
        s.panelSource = null;
        state.lastAppliedAt = 0;
        pushState();
      }
      return out;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async function evaluate(expr, opts) {
    if (!session) throw new Error("未连接");
    return session.cdp.eval(expr, opts);
  }

  async function screenshot({ retries = 3 } = {}) {
    const cdp = session?.cdp;
    if (!cdp) throw new Error("未连接");
    let lastErr = null;
    for (let i = 0; i < retries; i++) {
      try {
        const r = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, 20000);
        if (r?.data) return Buffer.from(r.data, "base64");
      } catch (e) {
        lastErr = e;
        await sleep(400);
      }
    }
    throw lastErr || new Error("screenshot empty");
  }

  async function pages() {
    try { return await listPages(port); } catch { return []; }
  }

  async function start() {
    stopped = false;
    scheduleWatch();
    await tryConnect();
    return { ...state };
  }

  async function stop() {
    stopped = true;
    connectionEpoch++;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearTimeout(watchTimer);
    watchTimer = null;
    const s = session;
    clearRetry(s);
    await uninstall();
    session = null;
    s?.cdp.close();
    state.targetUrl = null;
    state.lastAppliedAt = 0;
    pushState();
  }

  return {
    start, stop, apply, uninstall, evaluate, screenshot, pages, ensurePanel,
    get state() { return { ...state }; },
    get connected() { return !!session; },
    get hasPayload() { return !!lastPayload; },
  };
}
