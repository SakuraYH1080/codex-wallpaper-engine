// 回归：CDP 会话僵死（连接还在、任何命令都不回）时，injector 必须主动丢掉会话并重连。
//
// 真机事故（2026-11-23 12:45–12:53）：Codex 换代后旧 CDP target 被销毁，但 WebSocket
// 没有派发 close；watchTick 的 catch 直接 return，于是 session 永远指着死会话，
// 退避链原地空转。宿主进程活着、/status 也正常，看门人不会重启它 —— 插件彻底停摆，
// 只能手动重启宿主（那次正好发生在给用户交付「已修好」之后）。
//
// 这里用一个手写的 stub CDP 端点复现「连接在、命令不回」：先正常跑通一次注入，
// 再让它持续报错（等价于 eval 超时，走的是同一条 catch 分支 —— 区别只是真实环境里
// 要等 3 秒超时，这里立刻返回，否则一条用例光等待就要 10 秒以上），
// 断言会话被丢弃、targetUrl 归零，然后恢复响应，断言自动重连并重新注入。

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";

import { createInjector } from "../src/host/injector.mjs";

const MAIN_URL = "app://-/index.html";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function acceptKey(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

// 服务端 → 客户端：不 mask，单帧。
function frame(text) {
  const body = Buffer.from(text, "utf8");
  const len = body.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, body]);
}

// 客户端帧一定带 mask，长度可能是 7 / 16 / 64 位，且可能分片到达。
function createParser(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < offset + 2) return;
        len = buf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buf.length < offset + 8) return;
        len = Number(buf.readBigUInt64BE(offset));
        offset += 8;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.subarray(offset + len);
      if (opcode === 0x8) return;
      if (opcode === 0x1) onMessage(payload.toString("utf8"));
    }
  };
}

// 页面侧探针按表达式给出像样的返回值：timeOrigin 要是个正数，运行时探活要 true，
// 其余（document.body / readyState）给 true 就算文档就绪 —— 否则看门狗会把「运行时不在」
// 当成每轮都要重新注入，测出来的就不是僵死这条路径了。
// 页面侧探针按表达式给出像样的返回值，让注入流程能真的走完一轮：
// timeOrigin 要给正数、运行时探活要给 true、注入 panel.js 那一下要回 true，
// 而注入 runtime.js 那一下必须回 {ok:true}（sync 拿它当成功判据）。
// 不给的话每轮都判「运行时未就绪」，测到的就不是僵死这条路径了。
function replyFor(method, id, expression) {
  if (method !== "Runtime.evaluate") return { id, result: {} };
  const expr = String(expression || "");
  const reply = (value, type) => ({ id, result: { result: { type, value, description: String(value) } } });
  // 顺序有讲究：runtime.js 的注入表达式很长，里面也会提到 window.__CWE，
  // 所以先按「大块源码」判，再看短探针 —— 否则整段注入会被当成布尔探针回 true，
  // sync 拿到 out.ok === undefined 就判「运行时未就绪」。
  if (expr.length > 4000) {
    return { id, result: { result: { type: "object", value: { ok: true, installed: true, version: "stub" } } } };
  }
  if (expr.includes("__CWE?.panel")) return reply(true, "boolean");
  if (expr.includes("performance.timeOrigin")) return reply(1795400000000, "number");
  return reply(true, "boolean");
}

async function startStub() {
  const state = { quiet: false, sockets: new Set(), connects: 0, evaluated: 0, errors: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "stub/1.0", "Protocol-Version": "1.3",
        webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/browser/stub" }));
      return;
    }
    if (url.pathname === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "STUB", type: "page", url: MAIN_URL,
        webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/page/STUB" }]));
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " + acceptKey(req.headers["sec-websocket-key"]) + "\r\n\r\n"
    );
    state.connects++;
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
    socket.on("error", () => state.sockets.delete(socket));
    const parse = createParser((text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || msg.id === undefined) return;
      if (msg.method === "Runtime.evaluate") state.evaluated++;
      if (state.quiet) {
        state.errors++;
        socket.write(frame(JSON.stringify({
          id: msg.id,
          error: { code: -32000, message: "cdp timeout: " + msg.method },
        })));
        return;
      }
      socket.write(frame(JSON.stringify(replyFor(msg.method, msg.id, msg.params?.expression))));
    });
    socket.on("data", parse);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    port,
    state,
    close() {
      for (const s of state.sockets) { try { s.destroy(); } catch {} }
      server.closeAllConnections();
      server.close();
    },
  };
}

async function until(check, message, ms = 6000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error(message);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const stub = await startStub();
const logs = [];
const injector = createInjector({
  port: stub.port,
  mainUrl: MAIN_URL,
  bypassCsp: false,
  watchIntervalMs: 120,
  log: (level, message) => logs.push(level + " " + message),
});

try {
  const snapshot = await injector.start();
  assert.equal(snapshot.connected, true, "应该连上 stub 端点");

  await injector.apply({ image: "/stub.png" });
  await until(() => injector.state.injected && injector.state.lastAppliedAt > 0,
    "首次注入没有完成");
  const connectsAfterBoot = stub.state.connects;
  assert.equal(connectsAfterBoot, 1, "首次启动只应建一条会话");

  // 让它彻底不回话（等价于 eval 超时）。
  stub.state.quiet = true;
  await until(() => injector.state.targetUrl === null, "僵死会话没有被丢弃（targetUrl 仍指向死会话）");
  assert.ok(logs.some((line) => line.includes("CDP 会话已失效")), "丢弃会话时应留一条 warn");
  assert.equal(injector.state.connected, false, "丢弃后不该还报 connected");

  // 恢复响应：重连后应重新连上并重新注入。
  stub.state.quiet = false;
  await until(() => stub.state.connects >= connectsAfterBoot + 1, "没有发起重连");
  await until(() => injector.state.injected && injector.state.lastAppliedAt > 0,
    "重连后没有重新注入");
  assert.equal(injector.state.targetUrl !== null, true, "重连后 targetUrl 应重新指向主窗口");

  console.log("✓ 僵死会话被丢弃并自动重连（stub 端点，watchIntervalMs=120）");
  console.log("  connects=" + stub.state.connects +
    " quietErrors=" + stub.state.errors +
    " evaluated=" + stub.state.evaluated);
} finally {
  await injector.stop();
  stub.close();
}
