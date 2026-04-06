#!/usr/bin/env node

const net = require("net");
const path = require("path");
const readline = require("readline");

const HOST = process.env.CODEX_MIRROR_HOST || "127.0.0.1";
const PORT = Number(process.env.CODEX_MIRROR_PORT || 47655);

let socket = null;
let buffer = "";
let reconnectTimer = null;
let rl = null;
let status = {};
let didPrintHelp = false;

function shortId(value) {
  const source = typeof value === "string" ? value.trim() : "";
  if (!source) {
    return "none";
  }
  return source.length <= 12 ? source : source.slice(-12);
}

function promptText() {
  const workspace = status.cwd ? path.basename(status.cwd) : "disconnected";
  const thread = shortId(status.threadId);
  return `[${workspace}:${thread}]> `;
}

function setWindowTitle() {
  const workspace = status.cwd || "disconnected";
  const thread = shortId(status.threadId);
  process.stdout.write(`\u001b]0;Codex Mirror | ${workspace} | ${thread}\u0007`);
}

function ensureReadline() {
  if (rl) {
    return;
  }
  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: promptText(),
  });

  rl.on("line", (line) => {
    const text = line.trim();
    if (text === "/exit") {
      process.exit(0);
      return;
    }
    if (text === "/clear") {
      process.stdout.write("\x1Bc");
      rl.setPrompt(promptText());
      rl.prompt(true);
      return;
    }
    send({
      type: "input",
      text: line,
    });
    rl.prompt(true);
  });
}

function printLine(text = "") {
  if (rl) {
    process.stdout.write(`\n${text}\n`);
    rl.setPrompt(promptText());
    rl.prompt(true);
    return;
  }
  process.stdout.write(`${text}\n`);
}

function formatStatusSnapshot(nextStatus) {
  return [
    `[status] workspace=${nextStatus.cwd || "unknown"}`,
    `thread=${shortId(nextStatus.threadId)}`,
    `turn=${shortId(nextStatus.turnId)}`,
    `model=${nextStatus.model || "unknown"}`,
    `mode=${nextStatus.mode || "unknown"}`,
    `permission=${nextStatus.accessMode || "default"}`,
  ].join(" | ");
}

function handleMessage(message) {
  if (message.type === "hello") {
    printLine(message.text || "Connected.");
    if (!didPrintHelp && message.help) {
      printLine(message.help);
      didPrintHelp = true;
    }
    return;
  }

  if (message.type === "status") {
    const previous = status;
    status = message.status || {};
    setWindowTitle();
    const didChange =
      previous.cwd !== status.cwd ||
      previous.threadId !== status.threadId ||
      previous.model !== status.model ||
      previous.mode !== status.mode ||
      previous.turnId !== status.turnId;
    if (didChange) {
      printLine(formatStatusSnapshot(status));
    }
    return;
  }

  if (message.type === "event") {
    printLine(`[${message.kind || "event"}] ${message.text || ""}`);
    return;
  }

  if (message.type === "result") {
    printLine(message.text || "");
  }
}

function send(payload) {
  if (!socket || socket.destroyed) {
    printLine("Mirror server is not connected yet.");
    return;
  }
  socket.write(`${JSON.stringify(payload)}\n`);
}

function scheduleReconnect() {
  if (reconnectTimer) {
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 3000);
}

function connect() {
  socket = net.createConnection({ host: HOST, port: PORT });
  socket.setEncoding("utf8");

  socket.on("connect", () => {
    buffer = "";
    printLine(`Connected to mirror at ${HOST}:${PORT}`);
    send({ type: "hello" });
  });

  socket.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        handleMessage(JSON.parse(trimmed));
      } catch (error) {
        printLine(`Invalid server message: ${error.message}`);
      }
    }
  });

  socket.on("error", () => {
  });

  socket.on("close", () => {
    printLine("Mirror disconnected. Reconnecting in 3s...");
    scheduleReconnect();
  });
}

ensureReadline();
printLine("Codex mirror console");
printLine("Type /exit to close, /clear to clear the screen.");
connect();
