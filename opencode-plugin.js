import mqtt from "mqtt";
import aedes from "aedes";
import { createServer } from "net";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let client = null;
let brokerServer = null;
let msgCount = 0;
let lastWinnerState = "";
let lastPublishedState = "";
let lastPublishedAt = 0;
let watchdogTimer = null;
let errorResetTimer = null;
let pendingDoneTimer = null;
let heartbeatTimer = null;
let reconcileTimer = null;
let pubConfirmTimer = null;
let logWriteCount = 0;
let pluginInitialized = false;
let signalHandlersBound = false;
let reconciling = false;
let serverBaseUrl = "";

const projectStates = new Map();
const activeSessions = new Map(); // sessionID -> lastActivityTs
const sessionDirectories = new Map(); // sessionID -> directory
const loadedDirectories = new Set();
const subagentSessions = new Map(); // childSessionID -> parentSessionID
const pendingAuth = new Map(); // requestId -> { sessionID, type, ts, directory }

const TOPIC = "ai-led/state";
const PROJECT_TOPIC = "ai-led/project";
const ALIVE_TOPIC = "ai-led/alive";
const LOG_FILE = path.join(os.tmpdir(), "ai-led-events.log");
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2MB
const HEARTBEAT_MS = 60 * 1000; // 60s heartbeat for active/auth states
const RECONCILE_MS = 15 * 1000; // 15s server state reconciliation
const RECONCILE_GRACE_MS = 5 * 1000; // 5s grace for newly triggered sessions
const STALE_PROJECT_MS = 3 * 60 * 1000; // 3min TTL for crashed peer projects
const WATCHDOG_MS = 10 * 60 * 1000;
const ERROR_RESET_MS = 30 * 1000;
const PENDING_DONE_MS = 1500; // 延迟 1.5s 再亮绿灯，避免 subagent 返回/主 agent 接手间隙闪绿
const BROKER_PORT = 1883;
const DIR_HASH = crypto.createHash("sha256").update(process.cwd()).digest("hex").slice(0, 8);
const PROJECT_ID = `${DIR_HASH}-${process.pid}`;

function loadMqttConfig() {
  const configPaths = [
    path.join(__dirname, "mqtt-config.json"),
    path.join(process.cwd(), "mqtt-config.json"),
  ];
  for (const p of configPaths) {
    try {
      const raw = fs.readFileSync(p, "utf-8");
      return JSON.parse(raw);
    } catch {}
  }
  return { mode: "local", local: { host: "127.0.0.1", port: 1883 } };
}

const mqttConfig = loadMqttConfig();
const isRemoteMode = mqttConfig.mode === "remote";

function getBrokerUrl() {
  const cfg = isRemoteMode ? mqttConfig.remote : mqttConfig.local;
  return `mqtt://${cfg.host}:${cfg.port}`;
}

function getMqttOptions() {
  const base = {
    clientId: "opencode-ai-led-" + process.pid,
    reconnectPeriod: 3000,
    connectTimeout: 5000,
  };
  if (isRemoteMode && mqttConfig.remote.username) {
    base.username = mqttConfig.remote.username;
    base.password = mqttConfig.remote.password;
  }
  return base;
}

const PRIORITY = { error: 10, auth_required: 8, thinking: 5, done: 3, idle: 0 };

function maybeRotateLog() {
  try {
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {}
}

function log(line) {
  try {
    if (++logWriteCount % 100 === 0) maybeRotateLog();
    fs.appendFile(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`, () => {});
  } catch {}
}

function startEmbeddedBroker() {
  if (isRemoteMode) {
    log("远程 MQTT 模式，跳过内嵌 Broker 启动");
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const broker = aedes();
    const server = createServer(broker.handle);
    server.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        log(`端口 ${BROKER_PORT} 已被占用，降级为纯客户端模式`);
        resolve(false);
      } else {
        log(`Broker 错误: ${e.message}`);
      }
    });
    server.listen(BROKER_PORT, () => {
      brokerServer = server;
      log(`嵌入式 MQTT Broker 已启动，端口: ${BROKER_PORT}`);
      resolve(true);
    });
  });
}

function getClient() {
  if (!client || client.disconnected || client.closed) {
    const brokerUrl = getBrokerUrl();
    client = mqtt.connect(brokerUrl, getMqttOptions());
    client.on("error", (e) => log("MQTT error: " + e.message));
    client.on("connect", () => {
      log("MQTT 已连接");
      client.subscribe(PROJECT_TOPIC, { qos: 1 }, (err) => {
        if (err) {
          log("协调订阅失败: " + err.message);
        } else {
          log("已订阅协调 topic: " + PROJECT_TOPIC);
          // 订阅就绪后再广播一次当前状态，确保启动/重连阶段发出的消息能被自身协调器收到并覆盖陈旧 retain 状态
          publishProject(lastPublishedState || "idle", "mqtt ready", { force: true });
        }
      });
      client.subscribe(ALIVE_TOPIC, { qos: 1 }, (err) => {
        if (err) log("alive 订阅失败: " + err.message);
      });
    });
    client.on("message", (topic, message) => {
      if (topic === PROJECT_TOPIC) handleProjectMessage(topic, message);
      else if (topic === ALIVE_TOPIC) {
        try {
          const data = JSON.parse(message.toString());
          log(`[alive] ESP32 online, ip=${data.ip || "?"}`);
        } catch {
          log("[alive] raw: " + message.toString());
        }
      }
    });
  }
  return client;
}

function forceReconnect(reason) {
  log("MQTT " + reason + "，强制重建连接");
  const old = client;
  client = null;
  if (old) {
    try { old.end(true); } catch {}
  }
}

function publishProject(state, eventDetail, { force = false } = {}) {
  const now = Date.now();
  if (!force && state === lastPublishedState && now - lastPublishedAt < HEARTBEAT_MS) {
    return;
  }
  lastPublishedState = state;
  lastPublishedAt = now;

  const payload = JSON.stringify({
    state,
    ts: now,
    seq: ++msgCount,
    detail: eventDetail,
    project: PROJECT_ID,
  });
  const c = getClient();
  let confirmed = false;
  c.publish(PROJECT_TOPIC, payload, { qos: 1 }, (err) => {
    confirmed = true;
    clearTimeout(pubConfirmTimer);
    pubConfirmTimer = null;
    if (err) log("publish 失败: " + err.message);
  });
  if (!pubConfirmTimer) {
    pubConfirmTimer = setTimeout(() => {
      pubConfirmTimer = null;
      if (!confirmed && client === c && !c.disconnected) {
        forceReconnect("15s 未收到 PUBACK（连接假死）");
      }
    }, 15000);
  }
  log(`[project:${PROJECT_ID}] state=${state} event=${eventDetail} pendingAuth=${pendingAuth.size} activeSessions=${activeSessions.size}`);
}

function computeWinner() {
  const now = Date.now();
  let best = null;
  let bestPriority = -1;
  for (const [pid, info] of projectStates) {
    if (
      pid !== PROJECT_ID &&
      (info.state === "thinking" || info.state === "auth_required" || info.state === "error") &&
      typeof info.ts === "number" &&
      now - info.ts > STALE_PROJECT_MS
    ) {
      projectStates.delete(pid);
      log(`[coordinator] 清理超时僵尸项目: ${pid} (state=${info.state})`);
      continue;
    }
    const p = PRIORITY[info.state] ?? 0;
    if (p > bestPriority) {
      bestPriority = p;
      best = { pid, state: info.state };
    }
  }
  return best;
}

function broadcastWinnerIfChanged() {
  const winner = computeWinner();
  if (!winner) return;
  if (winner.state !== lastWinnerState) {
    lastWinnerState = winner.state;
    const payload = JSON.stringify({
      state: winner.state,
      ts: Date.now(),
      source: winner.pid,
    });
    const c = getClient();
    c.publish(TOPIC, payload, { qos: 1, retain: true });
    log(`[coordinator] winner=${winner.state} from=${winner.pid} total_projects=${projectStates.size}`);
  }
}

function handleProjectMessage(topic, message) {
  try {
    const data = JSON.parse(message.toString());
    const pid = data.project;
    const state = data.state;
    if (!pid || !state) return;
    projectStates.set(pid, { state, ts: data.ts || Date.now() });
    broadcastWinnerIfChanged();
  } catch (e) {
    log("协调消息处理错误: " + e.message);
  }
}

function armWatchdog() {
  if (pendingAuth.size > 0) return;
  clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null;
    if (pendingAuth.size === 0 && activeSessions.size > 0) {
      log(`[watchdog] ${WATCHDOG_MS}ms 无事件，强制回落 idle`);
      activeSessions.clear();
      sessionDirectories.clear();
      publishProject("idle", "watchdog timeout", { force: true });
    }
  }, WATCHDOG_MS);
  if (watchdogTimer.unref) watchdogTimer.unref();
}

function disarmWatchdog() {
  clearTimeout(watchdogTimer);
  watchdogTimer = null;
}

function clearErrorReset() {
  clearTimeout(errorResetTimer);
  errorResetTimer = null;
}

function cancelPendingDone() {
  clearTimeout(pendingDoneTimer);
  pendingDoneTimer = null;
}

function scheduleDone(eventDetail) {
  if (pendingDoneTimer) return;
  pendingDoneTimer = setTimeout(() => {
    pendingDoneTimer = null;
    if (pendingAuth.size === 0 && activeSessions.size === 0) {
      disarmWatchdog();
      publishProject("done", eventDetail, { force: true });
    }
  }, PENDING_DONE_MS);
  if (pendingDoneTimer.unref) pendingDoneTimer.unref();
}

function extractSessionID(event, input) {
  return (
    event?.properties?.sessionID ||
    event?.properties?.part?.sessionID ||
    event?.properties?.info?.sessionID ||
    event?.properties?.info?.id ||
    input?.sessionID ||
    null
  );
}

function recordSessionDirectory(sid, directory) {
  if (sid && directory) {
    sessionDirectories.set(sid, directory);
  }
}

function removeActiveSession(sid) {
  if (!sid) return;
  activeSessions.delete(sid);
  sessionDirectories.delete(sid);
}

function clearPendingAuthForSession(sessionID) {
  if (!sessionID) return;
  for (const [key, info] of pendingAuth) {
    if (info.sessionID === sessionID) {
      pendingAuth.delete(key);
    }
  }
}

function syncLocalState(eventDetail, { fallbackState = "done", force = false } = {}) {
  clearErrorReset();
  if (pendingAuth.size > 0) {
    cancelPendingDone();
    disarmWatchdog();
    publishProject("auth_required", eventDetail, { force });
    return;
  }
  if (activeSessions.size > 0) {
    cancelPendingDone();
    armWatchdog();
    publishProject("thinking", eventDetail, { force });
    return;
  }
  if (fallbackState === "done") {
    scheduleDone(eventDetail);
    return;
  }
  cancelPendingDone();
  disarmWatchdog();
  publishProject(fallbackState, eventDetail, { force });
}

function markThinking(sessionID, eventDetail, directory) {
  if (!sessionID) return;
  cancelPendingDone();
  activeSessions.set(sessionID, Date.now());
  recordSessionDirectory(sessionID, directory);
  // 红灯优先级最高：只要还有待确认的授权或提问，绝不允许被 thinking 覆盖
  if (pendingAuth.size > 0) {
    return;
  }
  armWatchdog();
  clearErrorReset();
  publishProject("thinking", eventDetail);
}

function addPendingAuth(type, event, directory) {
  const sessionID = extractSessionID(event);
  if (!sessionID) return;
  const requestId =
    event?.properties?.id ||
    event?.properties?.requestID ||
    `${type}:${sessionID}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
  pendingAuth.set(requestId, { sessionID, type, ts: Date.now(), directory });
  activeSessions.set(sessionID, Date.now());
  recordSessionDirectory(sessionID, directory);
  syncLocalState(`${type}.asked`, { force: lastPublishedState !== "auth_required" });
}

function removePendingAuth(type, event, eventName, directory) {
  const sessionID = extractSessionID(event);
  const requestId = event?.properties?.requestID || event?.properties?.id;

  if (requestId && pendingAuth.has(requestId)) {
    pendingAuth.delete(requestId);
  } else {
    // 兜底：若事件未携带匹配的 requestID，移除同类型/同会话最早的一条，避免红灯卡死
    for (const [key, info] of pendingAuth) {
      if (info.type === type && (!sessionID || info.sessionID === sessionID)) {
        pendingAuth.delete(key);
        break;
      }
    }
  }

  const isRejected = eventName === "question.rejected" || event?.properties?.reply === "reject";
  if (sessionID) {
    if (isRejected) {
      removeActiveSession(sessionID);
    } else {
      activeSessions.set(sessionID, Date.now());
      recordSessionDirectory(sessionID, directory);
    }
  }
  syncLocalState(eventName, { fallbackState: isRejected ? "idle" : "done", force: true });
}

function handleSessionIdle(sid, eventName, directory) {
  if (!sid) return;
  const hadSession = activeSessions.has(sid);
  removeActiveSession(sid);
  clearPendingAuthForSession(sid);

  // subagent 结束时控制权交回主 agent，保持 thinking，不触发 done 闪绿
  const parentID = subagentSessions.get(sid);
  if (parentID) {
    if (hadSession || !activeSessions.has(parentID)) {
      activeSessions.set(parentID, Date.now());
      recordSessionDirectory(parentID, directory);
    }
    syncLocalState("subagent.idle→parent", { force: false });
    return;
  }

  if (pendingAuth.size > 0 || activeSessions.size > 0 || lastPublishedState === "thinking" || lastPublishedState === "auth_required") {
    syncLocalState(eventName, { fallbackState: "done", force: true });
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function reconcileWithServer() {
  if (!serverBaseUrl || reconciling) return;
  const shouldCheck =
    activeSessions.size > 0 ||
    pendingAuth.size > 0 ||
    lastPublishedState === "thinking" ||
    lastPublishedState === "auth_required";
  if (!shouldCheck) return;

  reconciling = true;
  try {
    const dirsToQuery = new Set();
    for (const sid of activeSessions.keys()) {
      const dir = sessionDirectories.get(sid);
      if (dir) dirsToQuery.add(dir);
    }
    for (const info of pendingAuth.values()) {
      const dir = info.directory || sessionDirectories.get(info.sessionID);
      if (dir) dirsToQuery.add(dir);
    }
    if (dirsToQuery.size === 0) {
      for (const dir of loadedDirectories) dirsToQuery.add(dir);
    }

    const busyByDir = new Map(); // dir -> Set<sessionID>
    const queriedDirs = new Set();
    const liveAuthIdsByDir = new Map(); // dir -> Set<requestId>

    for (const dir of dirsToQuery) {
      try {
        const q = `directory=${encodeURIComponent(dir)}`;
        const statusMap = await fetchJson(`${serverBaseUrl}/session/status?${q}`);
        const busySet = new Set();
        if (statusMap && typeof statusMap === "object") {
          for (const [sid, st] of Object.entries(statusMap)) {
            if (st?.type === "busy" || st?.type === "retry") {
              busySet.add(sid);
            }
          }
        }
        busyByDir.set(dir, busySet);
        queriedDirs.add(dir);

        if (pendingAuth.size > 0) {
          const [perms, ques] = await Promise.all([
            fetchJson(`${serverBaseUrl}/permission?${q}`).catch(() => null),
            fetchJson(`${serverBaseUrl}/question?${q}`).catch(() => null),
          ]);
          if (Array.isArray(perms) && Array.isArray(ques)) {
            const authSet = new Set();
            for (const p of perms) if (p?.id) authSet.add(p.id);
            for (const item of ques) if (item?.id) authSet.add(item.id);
            liveAuthIdsByDir.set(dir, authSet);
          }
        }
      } catch {
        // 查询失败时保守跳过该目录，等待下次对账或 watchdog
      }
    }

    const now = Date.now();
    const prunedSessions = [];
    for (const [sid, lastTs] of activeSessions) {
      if (now - lastTs < RECONCILE_GRACE_MS) continue;
      const dir = sessionDirectories.get(sid);
      if (dir) {
        if (!queriedDirs.has(dir)) continue;
        if (!busyByDir.get(dir)?.has(sid)) {
          removeActiveSession(sid);
          prunedSessions.push(sid);
        }
      } else if (queriedDirs.size === loadedDirectories.size) {
        const stillBusy = [...busyByDir.values()].some((s) => s.has(sid));
        if (!stillBusy) {
          removeActiveSession(sid);
          prunedSessions.push(sid);
        }
      }
    }

    const prunedAuth = [];
    for (const [reqId, info] of pendingAuth) {
      if (now - info.ts < RECONCILE_GRACE_MS) continue;
      const dir = info.directory || sessionDirectories.get(info.sessionID);
      if (!dir || !liveAuthIdsByDir.has(dir)) continue;
      if (!liveAuthIdsByDir.get(dir).has(reqId)) {
        pendingAuth.delete(reqId);
        prunedAuth.push(reqId);
      }
    }

    if (prunedSessions.length > 0 || prunedAuth.length > 0) {
      log(`[reconcile] 清理失效状态 sessions=${prunedSessions.length} auth=${prunedAuth.length} remaining=${activeSessions.size}`);
      syncLocalState("reconcile", { fallbackState: "idle", force: true });
    } else if (
      activeSessions.size === 0 &&
      pendingAuth.size === 0 &&
      (lastPublishedState === "thinking" || lastPublishedState === "auth_required") &&
      !pendingDoneTimer
    ) {
      log("[reconcile] 检测到无活跃会话但状态残留，强制回落 idle");
      syncLocalState("reconcile:empty", { fallbackState: "idle", force: true });
    }
  } finally {
    reconciling = false;
  }
}

let cleaned = false;

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  disarmWatchdog();
  clearErrorReset();
  cancelPendingDone();
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  clearInterval(reconcileTimer);
  reconcileTimer = null;
  clearTimeout(pubConfirmTimer);
  pubConfirmTimer = null;
  activeSessions.clear();
  sessionDirectories.clear();
  subagentSessions.clear();
  pendingAuth.clear();
  if (client && !client.disconnected && !client.closed) {
    try {
      publishProject("idle", "process exit", { force: true });
      projectStates.set(PROJECT_ID, { state: "idle", ts: Date.now() });
      broadcastWinnerIfChanged();
    } catch {}
  }
  if (client) client.end(false);
  if (brokerServer) brokerServer.close();
  log("AiLedPlugin 已清理");
}

export const AiLedPlugin = async (ctx) => {
  const dir = ctx?.directory || process.cwd();
  loadedDirectories.add(dir);
  if (ctx?.serverUrl) {
    serverBaseUrl = ctx.serverUrl
      .toString()
      .replace(/\/$/, "")
      .replace("://0.0.0.0", "://127.0.0.1");
  }

  if (!pluginInitialized) {
    pluginInitialized = true;
    const modeLabel = isRemoteMode ? "remote" : "local";
    maybeRotateLog();
    log(`AiLedPlugin 加载 (v9 - ${modeLabel} mode) project=${PROJECT_ID}`);

    startEmbeddedBroker();

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (
        (lastPublishedState === "auth_required" && pendingAuth.size > 0) ||
        (lastPublishedState === "thinking" && activeSessions.size > 0)
      ) {
        publishProject(lastPublishedState, "heartbeat", { force: true });
      }
      broadcastWinnerIfChanged();
    }, HEARTBEAT_MS);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    clearInterval(reconcileTimer);
    reconcileTimer = setInterval(() => {
      reconcileWithServer();
    }, RECONCILE_MS);
    if (reconcileTimer.unref) reconcileTimer.unref();

    if (!signalHandlersBound) {
      signalHandlersBound = true;
      process.on("exit", cleanup);
      process.on("beforeExit", () => {
        if (cleaned) return;
        cleanup();
        setTimeout(() => {}, 300);
      });
      process.on("SIGINT", () => { cleanup(); setTimeout(() => process.exit(0), 300); });
      process.on("SIGTERM", () => { cleanup(); setTimeout(() => process.exit(0), 300); });
    }

    publishProject("idle", "plugin loaded", { force: true });
  }

  return {
    event: async ({ event }) => {
      switch (event.type) {
        case "message.updated": {
          const info = event.properties?.info ?? event.data;
          if (info?.role === "assistant" && !info?.time?.completed && !info?.finish) {
            markThinking(extractSessionID(event), "message.updated:assistant", dir);
          }
          break;
        }
        case "message.part.updated": {
          if (event?.properties?.part?.type === "step-finish") break;
          markThinking(extractSessionID(event), "message.part.updated", dir);
          break;
        }
        case "message.part.delta":
          markThinking(extractSessionID(event), "message.part.delta", dir);
          break;
        case "session.diff":
          // 快照 diff 会在 session.idle 后异步触发，不能用于激活或续命 thinking
          break;
        case "permission.asked":
          addPendingAuth("permission", event, dir);
          break;
        case "permission.replied":
          removePendingAuth("permission", event, "permission.replied", dir);
          break;
        case "question.asked":
          addPendingAuth("question", event, dir);
          break;
        case "question.replied":
          removePendingAuth("question", event, "question.replied", dir);
          break;
        case "question.rejected":
          removePendingAuth("question", event, "question.rejected", dir);
          break;
        case "session.created":
        case "session.updated": {
          const info = event.properties?.info;
          if (info?.id && info?.parentID) {
            subagentSessions.set(info.id, info.parentID);
            if (subagentSessions.size > 500) {
              const firstKey = subagentSessions.keys().next().value;
              if (firstKey) subagentSessions.delete(firstKey);
            }
          }
          break;
        }
        case "session.idle":
          handleSessionIdle(extractSessionID(event), "session.idle", dir);
          break;
        case "session.error": {
          const sid = extractSessionID(event);
          if (sid) {
            removeActiveSession(sid);
            clearPendingAuthForSession(sid);
          } else {
            activeSessions.clear();
            sessionDirectories.clear();
            pendingAuth.clear();
          }
          if (pendingAuth.size > 0 || activeSessions.size > 0) {
            syncLocalState("session.error", { force: true });
          } else {
            cancelPendingDone();
            disarmWatchdog();
            publishProject("error", "session.error", { force: true });
            clearErrorReset();
            errorResetTimer = setTimeout(() => {
              errorResetTimer = null;
              if (pendingAuth.size === 0 && activeSessions.size === 0 && lastPublishedState === "error") {
                publishProject("idle", "error→idle timeout", { force: true });
              }
            }, ERROR_RESET_MS);
            if (errorResetTimer.unref) errorResetTimer.unref();
          }
          break;
        }
        case "session.deleted": {
          const sid = extractSessionID(event);
          removeActiveSession(sid);
          if (sid) subagentSessions.delete(sid);
          clearPendingAuthForSession(sid);
          if (lastPublishedState === "auth_required" || lastPublishedState === "thinking") {
            syncLocalState("session.deleted", { fallbackState: "idle", force: true });
          }
          break;
        }
        case "session.status": {
          const sid = extractSessionID(event);
          const statusType = event?.properties?.status?.type;
          if (!sid) break;
          if (statusType === "busy" || statusType === "retry") {
            markThinking(sid, `session.status:${statusType}`, dir);
          } else if (statusType === "idle") {
            handleSessionIdle(sid, "session.status:idle", dir);
          }
          break;
        }
        default:
          break;
      }
    },
    "tool.execute.before": async (input) => {
      const tool = input?.tool || "?";
      markThinking(extractSessionID(null, input), `tool.execute.before:${tool}`, dir);
    },
    "tool.execute.after": async (input) => {
      const tool = input?.tool || "?";
      markThinking(extractSessionID(null, input), `tool.execute.after:${tool}`, dir);
    },
  };
};
