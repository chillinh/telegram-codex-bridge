#!/usr/bin/env node

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { EventEmitter } = require("events");
const { randomBytes } = require("crypto");
const { promisify } = require("util");
const { createCodexTransport } = require("./lib/codex-transport");

const execFileAsync = promisify(execFile);

const MENU_LABELS = {
  status: "Trang thai",
  models: "Models",
  mode: "Mode",
  permission: "Permission",
  workspace: "Workspace",
  accounts: "Accounts",
  newSession: "Session moi",
  restart: "Restart",
  help: "Tro giup",
  menu: "Menu",
};

const MODEL_OPTIONS = [
  { id: "gpt-5.4", label: "GPT-5.4" },
  { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
  { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  { id: "gpt-5.2", label: "GPT-5.2" },
  { id: "gpt-5.2-codex", label: "GPT-5.2 Codex" },
];

const MODE_OPTIONS = [
  { id: "default", label: "Default", description: "Chat va thuc thi binh thuong." },
  { id: "plan", label: "Plan", description: "Yeu cau Codex lap ke hoach truoc khi lam." },
];

const ACCESS_MODE_OPTIONS = [
  {
    id: "default",
    label: "Default",
    menuTitle: "Default",
    description: "Hoi phe duyet khi can chay tool/rui ro cao.",
    approvalPolicies: ["on-request", "onRequest"],
    sandboxPolicy: {
      type: "workspaceWrite",
      networkAccess: true,
    },
    sandboxLegacy: "workspace-write",
    aliases: ["default", "ask", "on-request", "onrequest"],
  },
  {
    id: "full-access",
    label: "Full Access",
    menuTitle: "Full Access",
    description: "Khong hoi phe duyet, cho phep full filesystem.",
    approvalPolicies: ["never"],
    sandboxPolicy: {
      type: "dangerFullAccess",
    },
    sandboxLegacy: "danger-full-access",
    aliases: ["full", "full-access", "full_access", "full access", "never"],
  },
];

const TELEGRAM_MAX_MESSAGE = 4096;
const PAIRING_TTL_MS = 60 * 60 * 1000;
const UPDATE_TIMEOUT_SECONDS = 30;
const TYPING_REFRESH_MS = 4000;
const EDIT_REFRESH_MS = 1200;
const TURN_TIMEOUT_MS = 15 * 60 * 1000;
const MIRROR_HOST = coerceMirrorHost(process.env.CODEX_MIRROR_HOST);
const MIRROR_PORT = coerceMirrorPort(process.env.CODEX_MIRROR_PORT);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const STATE_DIR_OVERRIDE = typeof process.env.CODEX_TELEGRAM_BRIDGE_STATE_DIR === "string"
  ? process.env.CODEX_TELEGRAM_BRIDGE_STATE_DIR.trim()
  : "";
const DEFAULT_STATE_DIR = STATE_DIR_OVERRIDE
  ? path.resolve(STATE_DIR_OVERRIDE)
  : path.join(os.homedir(), ".codex-telegram-bridge");
const STATE_FILE = path.join(DEFAULT_STATE_DIR, "state.json");
const LOG_FILE = path.join(DEFAULT_STATE_DIR, "bridge.log");
const RUN_DIR = path.join(PROJECT_ROOT, ".run");
const PAUSED_FLAG_FILE = path.join(RUN_DIR, "paused.flag");
const SHUTDOWN_FLAG_FILE = path.join(RUN_DIR, "shutdown.flag");
const LOCAL_ELECTRON_CLI = path.join(PROJECT_ROOT, "node_modules", "electron", "cli.js");
const CODEX_MANAGER_HELPER = path.join(__dirname, "codex-manager-electron-helper.js");

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function appendLog(message) {
  ensureParentDir(LOG_FILE);
  fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${message}\n`, "utf8");
}

function ensureRunDir() {
  fs.mkdirSync(RUN_DIR, { recursive: true });
}

function syncFlagFile(filePath, enabled, contents = "") {
  ensureRunDir();
  if (enabled) {
    fs.writeFileSync(filePath, contents || "1\n", "utf8");
    return;
  }
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

function coerceMirrorHost(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || "127.0.0.1";
}

function coerceMirrorPort(value) {
  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535) {
    return numeric;
  }
  return 47655;
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalizeUserId(value) {
  if (value == null) {
    return null;
  }
  const normalized = String(value).trim();
  return normalized ? normalized : null;
}

function coerceTrimmedString(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function getAccessModeOption(mode) {
  const normalized = coerceTrimmedString(mode) && coerceTrimmedString(mode).toLowerCase();
  if (!normalized) {
    return ACCESS_MODE_OPTIONS[0];
  }
  return ACCESS_MODE_OPTIONS.find((option) => option.id === normalized || option.aliases.includes(normalized)) || ACCESS_MODE_OPTIONS[0];
}

function createEmptyPauseState() {
  return {
    enabled: false,
    pausedBy: null,
    pausedAt: null,
  };
}

function normalizePauseState(value) {
  if (!isPlainObject(value) || value.enabled !== true) {
    return createEmptyPauseState();
  }

  return {
    enabled: true,
    pausedBy: normalizeUserId(value.pausedBy),
    pausedAt: coerceTrimmedString(value.pausedAt) || new Date().toISOString(),
  };
}

function createDefaultState() {
  return {
    approvedUserIds: [],
    pendingPairingsByCode: {},
    preferencesByUserId: {},
    chatByUserId: {},
    bridgePaused: createEmptyPauseState(),
  };
}

function loadState() {
  ensureParentDir(STATE_FILE);
  if (!fs.existsSync(STATE_FILE)) {
    return createDefaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return {
      approvedUserIds: Array.isArray(parsed.approvedUserIds) ? parsed.approvedUserIds : [],
      pendingPairingsByCode: isPlainObject(parsed.pendingPairingsByCode) ? parsed.pendingPairingsByCode : {},
      preferencesByUserId: isPlainObject(parsed.preferencesByUserId) ? parsed.preferencesByUserId : {},
      chatByUserId: isPlainObject(parsed.chatByUserId) ? parsed.chatByUserId : {},
      bridgePaused: normalizePauseState(parsed.bridgePaused),
    };
  } catch (error) {
    appendLog(`state_read_error ${String(error && error.message || error)}`);
    return createDefaultState();
  }
}

function saveState(state) {
  ensureParentDir(STATE_FILE);
  const normalizedState = {
    ...createDefaultState(),
    ...state,
    bridgePaused: normalizePauseState(state && state.bridgePaused),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(normalizedState, null, 2), "utf8");
  syncFlagFile(
    PAUSED_FLAG_FILE,
    normalizedState.bridgePaused.enabled,
    JSON.stringify(normalizedState.bridgePaused, null, 2)
  );
}

function mutateState(mutator) {
  const state = loadState();
  const result = mutator(state) || state;
  saveState(result);
  return result;
}

function getUserPreference(userId) {
  const state = loadState();
  return state.preferencesByUserId[normalizeUserId(userId)] || {};
}

function updateUserPreference(userId, partial) {
  const key = normalizeUserId(userId);
  if (!key) {
    return;
  }
  mutateState((state) => {
    const current = state.preferencesByUserId[key] || {};
    state.preferencesByUserId[key] = {
      ...current,
      ...partial,
    };
    return state;
  });
}

function setChatBinding(userId, chatId) {
  const key = normalizeUserId(userId);
  if (!key) {
    return;
  }
  mutateState((state) => {
    state.chatByUserId[key] = chatId;
    return state;
  });
}

function getChatBinding(userId) {
  const state = loadState();
  return state.chatByUserId[normalizeUserId(userId)] || null;
}

function getBridgePauseState() {
  return normalizePauseState(loadState().bridgePaused);
}

function isBridgePaused() {
  return getBridgePauseState().enabled;
}

function setBridgePauseState(enabled, pausedBy = null) {
  const normalizedUserId = normalizeUserId(pausedBy);
  const pauseState = enabled
    ? {
        enabled: true,
        pausedBy: normalizedUserId,
        pausedAt: new Date().toISOString(),
      }
    : createEmptyPauseState();

  mutateState((state) => {
    state.bridgePaused = pauseState;
    return state;
  });

  return pauseState;
}

function resolveStoredWorkspace(candidate) {
  const raw = coerceTrimmedString(candidate);
  if (raw && fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
    return path.resolve(raw);
  }
  return process.cwd();
}

function resolveStoredModel(candidate) {
  const normalized = coerceTrimmedString(candidate);
  if (MODEL_OPTIONS.some((option) => option.id === normalized)) {
    return normalized;
  }
  return MODEL_OPTIONS[0].id;
}

function resolveStoredMode(candidate) {
  const normalized = coerceTrimmedString(candidate);
  if (MODE_OPTIONS.some((option) => option.id === normalized)) {
    return normalized;
  }
  return MODE_OPTIONS[0].id;
}

function resolveStoredAccessMode(candidate) {
  return getAccessModeOption(candidate).id;
}

function buildStoredStatus(userId) {
  const preferences = getUserPreference(userId);
  const pauseState = getBridgePauseState();

  return {
    model: resolveStoredModel(preferences.model),
    mode: resolveStoredMode(preferences.mode),
    accessMode: resolveStoredAccessMode(preferences.accessMode),
    threadId: coerceTrimmedString(preferences.threadId),
    turnId: null,
    cwd: resolveStoredWorkspace(preferences.cwd),
    sessionPath: coerceTrimmedString(preferences.sessionPath),
    pendingApprovals: 0,
    threadStatus: pauseState.enabled ? "paused" : "idle",
    bridgePaused: pauseState.enabled,
  };
}

function buildRecentWorkspaces(current, nextWorkspace) {
  return [nextWorkspace, ...(Array.isArray(current) ? current : [])]
    .map((value) => typeof value === "string" ? value.trim() : "")
    .filter((value, index, arr) => value && arr.indexOf(value) === index)
    .slice(0, 8);
}

function generatePairCode() {
  return randomBytes(4).toString("hex").slice(0, 6).toUpperCase();
}

function registerPairingCode(userId) {
  const code = generatePairCode();
  mutateState((state) => {
    state.pendingPairingsByCode[code] = {
      userId: normalizeUserId(userId),
      expiresAt: Date.now() + PAIRING_TTL_MS,
    };
    return state;
  });
  return code;
}

function approvePairingCode(code) {
  const normalized = String(code || "").trim().toUpperCase();
  if (!normalized) {
    return { ok: false, error: "Missing pairing code." };
  }

  const state = loadState();
  const entry = state.pendingPairingsByCode[normalized];
  if (!entry) {
    return { ok: false, error: "Unknown or expired code." };
  }
  if (!entry.userId) {
    return { ok: false, error: "Pairing record is invalid." };
  }
  if (Date.now() > Number(entry.expiresAt || 0)) {
    delete state.pendingPairingsByCode[normalized];
    saveState(state);
    return { ok: false, error: "Code expired. Send /pair again in Telegram." };
  }

  delete state.pendingPairingsByCode[normalized];
  if (!state.approvedUserIds.includes(entry.userId)) {
    state.approvedUserIds.push(entry.userId);
  }
  saveState(state);
  return { ok: true, userId: entry.userId };
}

function isApprovedUser(userId) {
  const state = loadState();
  return state.approvedUserIds.includes(normalizeUserId(userId));
}

function buildReplyKeyboard() {
  return {
    keyboard: [
      [{ text: MENU_LABELS.status }, { text: MENU_LABELS.models }],
      [{ text: MENU_LABELS.mode }, { text: MENU_LABELS.permission }],
      [{ text: MENU_LABELS.workspace }, { text: MENU_LABELS.accounts }],
      [{ text: MENU_LABELS.newSession }, { text: MENU_LABELS.restart }],
      [{ text: MENU_LABELS.help }, { text: MENU_LABELS.menu }],
    ],
    resize_keyboard: true,
  };
}

function buildInlineKeyboard(rows) {
  return {
    inline_keyboard: rows,
  };
}

function buildModelsKeyboard(currentModel) {
  const rows = [];
  for (let index = 0; index < MODEL_OPTIONS.length; index += 2) {
    const row = MODEL_OPTIONS.slice(index, index + 2).map((option) => ({
      text: `${currentModel === option.id ? "[x] " : ""}${option.label}`,
      callback_data: `model:${option.id}`,
    }));
    rows.push(row);
  }
  rows.push([
    { text: "Status", callback_data: "menu:status" },
    { text: "Menu", callback_data: "menu:main" },
  ]);
  return buildInlineKeyboard(rows);
}

function buildModesKeyboard(currentMode) {
  const rows = MODE_OPTIONS.map((option) => ([{
    text: `${currentMode === option.id ? "[x] " : ""}${option.label}`,
    callback_data: `mode:${option.id}`,
  }]));
  rows.push([
    { text: "Status", callback_data: "menu:status" },
    { text: "Menu", callback_data: "menu:main" },
  ]);
  return buildInlineKeyboard(rows);
}

function buildPermissionsKeyboard(currentAccessMode) {
  const rows = ACCESS_MODE_OPTIONS.map((option) => ([{
    text: `${currentAccessMode === option.id ? "[x] " : ""}${option.menuTitle}`,
    callback_data: `permission:${option.id}`,
  }]));
  rows.push([
    { text: "Status", callback_data: "menu:status" },
    { text: "Menu", callback_data: "menu:main" },
  ]);
  return buildInlineKeyboard(rows);
}

function truncate(text, maxLength) {
  const source = String(text || "");
  if (source.length <= maxLength) {
    return source;
  }
  return `${source.slice(0, Math.max(0, maxLength - 3))}...`;
}

function splitTelegramMessage(text) {
  const source = String(text || "").trim() || "(empty)";
  if (source.length <= TELEGRAM_MAX_MESSAGE) {
    return [source];
  }

  const parts = [];
  let remaining = source;
  while (remaining.length > TELEGRAM_MAX_MESSAGE) {
    let cut = remaining.lastIndexOf("\n", TELEGRAM_MAX_MESSAGE);
    if (cut < TELEGRAM_MAX_MESSAGE / 2) {
      cut = remaining.lastIndexOf(" ", TELEGRAM_MAX_MESSAGE);
    }
    if (cut < TELEGRAM_MAX_MESSAGE / 2) {
      cut = TELEGRAM_MAX_MESSAGE;
    }
    parts.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) {
    parts.push(remaining);
  }
  return parts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateForTelegram(text, limit) {
  const source = String(text || "");
  if (source.length <= limit) {
    return source;
  }
  return `${source.slice(0, Math.max(0, limit - 12))}\n\n...(cat bot)`;
}

function shortId(value) {
  const source = coerceTrimmedString(value);
  if (!source) {
    return "none";
  }
  return source.length <= 12 ? source : source.slice(-12);
}

function safeJson(value, maxLength = 800) {
  try {
    return truncate(JSON.stringify(value), maxLength);
  } catch {
    return truncate(String(value), maxLength);
  }
}

function resolveAppDataDir() {
  return process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
}

function resolveCodexManagerElectronUserDataDir() {
  return process.env.CODEX_MANAGER_ELECTRON_USER_DATA_DIR
    || path.join(resolveAppDataDir(), "codex-manager");
}

function resolveCodexManagerStateFile() {
  return process.env.CODEX_MANAGER_STATE_PATH
    || path.join(resolveAppDataDir(), "CodexManager", "state.json");
}

function resolveLocalElectronCli() {
  return process.env.TELEGRAM_BRIDGE_ELECTRON_CLI || LOCAL_ELECTRON_CLI;
}

function loadCodexManagerState() {
  const stateFilePath = resolveCodexManagerStateFile();
  if (!fs.existsSync(stateFilePath)) {
    return null;
  }

  const parsed = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
  const activeAccountId = coerceTrimmedString(parsed.activeAccountId);
  const rawAccounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
  const accounts = rawAccounts.map((account) => ({
    id: coerceTrimmedString(account.id),
    label: coerceTrimmedString(account.label) || "Unnamed account",
    accountEmail: coerceTrimmedString(account.accountEmail),
    accountId: coerceTrimmedString(account.accountId),
    authSource: coerceTrimmedString(account.authSource) || "unknown",
    quota: isPlainObject(account.quota) ? account.quota : null,
    createdAt: coerceTrimmedString(account.createdAt),
    updatedAt: coerceTrimmedString(account.updatedAt),
    lastUsedAt: coerceTrimmedString(account.lastUsedAt),
    lastWarmupAt: coerceTrimmedString(account.lastWarmupAt),
    notes: coerceTrimmedString(account.notes),
    tags: Array.isArray(account.tags) ? account.tags.filter((value) => typeof value === "string" && value.trim()) : [],
    isActive: coerceTrimmedString(account.id) === activeAccountId,
  })).filter((account) => account.id);

  return {
    stateFilePath,
    activeAccountId,
    accounts,
  };
}

function resolveActiveCodexManagerAccount() {
  const state = loadCodexManagerState();
  if (!state) {
    return null;
  }
  return {
    ...state,
    activeAccount: state.accounts.find((account) => account.isActive) || null,
  };
}

async function runCodexManagerHelper(action, args = []) {
  const electronCliPath = resolveLocalElectronCli();
  if (!fs.existsSync(electronCliPath)) {
    throw new Error(
      `Electron CLI not found: ${electronCliPath}. Run npm install in the project folder first.`
    );
  }
  if (!fs.existsSync(CODEX_MANAGER_HELPER)) {
    throw new Error(`Codex Manager helper not found: ${CODEX_MANAGER_HELPER}`);
  }

  ensureParentDir(path.join(DEFAULT_STATE_DIR, "helper-placeholder.txt"));
  const outputFilePath = path.join(
    DEFAULT_STATE_DIR,
    `codex-manager-helper-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
  );

  try {
    const { stdout } = await execFileAsync(
      "node",
      [electronCliPath, CODEX_MANAGER_HELPER, action, ...args],
      {
        cwd: PROJECT_ROOT,
        windowsHide: true,
        timeout: 120000,
        env: {
          ...process.env,
          CODEX_MANAGER_HELPER_OUTPUT: outputFilePath,
          CODEX_MANAGER_STATE_PATH: resolveCodexManagerStateFile(),
          CODEX_MANAGER_ELECTRON_USER_DATA_DIR: resolveCodexManagerElectronUserDataDir(),
        },
      }
    );

    let payloadText = null;
    if (fs.existsSync(outputFilePath)) {
      payloadText = fs.readFileSync(outputFilePath, "utf8");
    } else {
      const lines = String(stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      payloadText = lines[lines.length - 1] || "{}";
    }

    const payload = JSON.parse(payloadText);
    if (!payload.ok) {
      throw new Error(payload.error || "Codex Manager helper failed.");
    }
    return payload.result;
  } finally {
    if (fs.existsSync(outputFilePath)) {
      fs.unlinkSync(outputFilePath);
    }
  }
}

function roundPercent(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

function formatQuotaWindowLine(label, windowSnapshot) {
  if (!windowSnapshot || typeof windowSnapshot !== "object") {
    return `${label}: unknown`;
  }

  const pieces = [];
  const usedPercent = roundPercent(windowSnapshot.usedPercent);
  if (usedPercent != null) {
    pieces.push(`${usedPercent}% used`);
  } else if (Number.isFinite(windowSnapshot.remaining) && Number.isFinite(windowSnapshot.total)) {
    pieces.push(`${windowSnapshot.remaining}/${windowSnapshot.total} left`);
  } else if (Number.isFinite(windowSnapshot.used) && Number.isFinite(windowSnapshot.total)) {
    pieces.push(`${windowSnapshot.used}/${windowSnapshot.total} used`);
  } else {
    pieces.push("unknown");
  }

  if (coerceTrimmedString(windowSnapshot.resetsAt)) {
    pieces.push(`reset ${windowSnapshot.resetsAt}`);
  }

  return `${label}: ${pieces.join(" | ")}`;
}

function formatAccountShortLine(account, index) {
  const marker = account.isActive ? "[x]" : "[ ]";
  const identity = account.accountEmail || account.accountId || "No identity";
  const status = coerceTrimmedString(account.quota && account.quota.status) || "unknown";
  return `${index + 1}. ${marker} ${account.label} | ${identity} | ${status}`;
}

function formatAccountsText(accounts, activeAccountId) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return [
      "Khong tim thay account trong Codex Manager.",
      `State file: ${resolveCodexManagerStateFile()}`,
    ].join("\n");
  }

  const lines = ["Accounts tu Codex Manager:"];
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index];
    const enrichedAccount = {
      ...account,
      isActive: account.isActive || account.id === activeAccountId,
    };
    lines.push(formatAccountShortLine(enrichedAccount, index));
    lines.push(`   ${formatQuotaWindowLine("Weekly", enrichedAccount.quota && enrichedAccount.quota.weekly)}`);
    lines.push(`   ${formatQuotaWindowLine("5h", enrichedAccount.quota && enrichedAccount.quota.fiveHour)}`);
  }
  lines.push("");
  lines.push("Gui /switch_acc <so> de doi account.");
  return lines.join("\n");
}

function buildAccountsKeyboard(accounts, activeAccountId) {
  const rows = accounts.slice(0, 10).map((account, index) => ([{
    text: `${(account.id === activeAccountId || account.isActive) ? "[x] " : ""}${index + 1}. ${truncate(account.label, 20)}`,
    callback_data: `account:${account.id}`,
  }]));
  rows.push([
    { text: "Status", callback_data: "menu:status" },
    { text: "Menu", callback_data: "menu:main" },
  ]);
  return buildInlineKeyboard(rows);
}

function formatStatusText(status, accountContext = null) {
  const lines = [
    "Codex Telegram status:",
    `- Bridge paused: ${status.bridgePaused ? "yes" : "no"}`,
    `- Model: ${status.model}`,
    `- Mode: ${status.mode}`,
    `- Permission: ${status.accessMode || "default"}`,
    `- Thread: ${status.threadId || "none"}`,
    `- Turn: ${status.turnId || "idle"}`,
    `- Workspace: ${status.cwd}`,
    `- Session file: ${status.sessionPath || "unknown"}`,
    `- Pending approvals: ${status.pendingApprovals}`,
  ];

  if (!accountContext) {
    return lines.join("\n");
  }

  if (!accountContext.activeAccount) {
    lines.push("- Account: none");
    if (accountContext.stateFilePath) {
      lines.push(`- Codex Manager: ${accountContext.stateFilePath}`);
    }
    return lines.join("\n");
  }

  const account = accountContext.activeAccount;
  lines.push(`- Account: ${account.label}`);
  lines.push(`- Email/ID: ${account.accountEmail || account.accountId || "unknown"}`);
  lines.push(`- Quota status: ${coerceTrimmedString(account.quota && account.quota.status) || "unknown"}`);
  lines.push(`- ${formatQuotaWindowLine("Weekly", account.quota && account.quota.weekly)}`);
  lines.push(`- ${formatQuotaWindowLine("5h", account.quota && account.quota.fiveHour)}`);
  if (coerceTrimmedString(account.quota && account.quota.refreshedAt)) {
    lines.push(`- Quota refreshed: ${account.quota.refreshedAt}`);
  }
  return lines.join("\n");
}

function formatHelpText() {
  return [
    "Lenh Telegram co san:",
    "/start - mo bot, va neu dang pause thi bat lai",
    "/menu - mo menu nhanh",
    "/status - xem model, mode, permission, thread, workspace, quota",
    "/models - chon model",
    "/mode - chon mode Default/Plan",
    "/permission - chon default/full access",
    "/workspace - chon workspace bang menu",
    "/set_workspace D:\\duong_dan - doi workspace",
    "/accounts - xem danh sach account trong Codex Manager",
    "/switch_acc 1 - doi sang account theo so thu tu",
    "/new_session - tao thread moi",
    "/restart - restart runtime Codex hien tai",
    "/stop - yeu cau dung turn dang chay",
    "/shutdown - tam dung bot cho den khi gui /start",
    "/pair - lay ma pair",
    "/help - xem huong dan nay",
    "",
    "Sau khi pair xong, moi tin nhan text se duoc gui vao Codex CLI.",
    "Luu y: /stop chi dung turn hien tai, /shutdown moi la tam dung toan bo bot.",
  ].join("\n");
}

function formatWorkspaceText(currentWorkspace, choices) {
  const lines = choices.map((workspacePath, index) => {
    const marker = path.normalize(currentWorkspace) === path.normalize(workspacePath) ? "[x]" : "[ ]";
    return `${index + 1}. ${marker} ${workspacePath}`;
  });
  return [
    "Chon workspace:",
    ...lines,
    "",
    "Neu khong co trong danh sach, gui:",
    "/set_workspace D:\\duong_dan\\toi\\project",
  ].join("\n");
}

function buildWorkspaceKeyboard(choices, currentWorkspace) {
  const rows = choices.map((workspacePath, index) => ([{
    text: `${path.normalize(currentWorkspace) === path.normalize(workspacePath) ? "[x] " : ""}${truncate(path.basename(workspacePath) || workspacePath, 28)}`,
    callback_data: `workspaceidx:${index}`,
  }]));
  rows.push([{ text: "Nhap path", callback_data: "menu:workspace_help" }]);
  rows.push([
    { text: "Status", callback_data: "menu:status" },
    { text: "Menu", callback_data: "menu:main" },
  ]);
  return buildInlineKeyboard(rows);
}

class TelegramApi {
  constructor(token) {
    this.token = token;
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  async call(method, body = undefined) {
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: body == null ? undefined : {
        "content-type": "application/json",
      },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    if (!payload.ok) {
      throw new Error(payload.description || `Telegram ${method} failed`);
    }
    return payload.result;
  }

  async getMe() {
    return this.call("getMe");
  }

  async getUpdates(offset) {
    return this.call("getUpdates", {
      offset,
      timeout: UPDATE_TIMEOUT_SECONDS,
      allowed_updates: ["message", "callback_query"],
    });
  }

  async setMyCommands() {
    return this.call("setMyCommands", {
      commands: [
        { command: "start", description: "Mo bot va hien huong dan" },
        { command: "menu", description: "Hien menu nhanh" },
        { command: "help", description: "Xem tat ca lenh" },
        { command: "status", description: "Xem trang thai hien tai" },
        { command: "models", description: "Chon model" },
        { command: "mode", description: "Chon mode Default/Plan" },
        { command: "permission", description: "Chon default/full access" },
        { command: "workspace", description: "Chon workspace" },
        { command: "set_workspace", description: "Dat workspace bang duong dan" },
        { command: "accounts", description: "Xem account tu Codex Manager" },
        { command: "switch_acc", description: "Doi account theo so thu tu" },
        { command: "new_session", description: "Tao thread moi" },
        { command: "restart", description: "Restart runtime Codex hien tai" },
        { command: "stop", description: "Dung turn dang chay" },
        { command: "shutdown", description: "Tam dung bot den khi /start" },
        { command: "pair", description: "Lay ma pair cho Telegram" }
      ],
    });
  }

  async sendMessage(chatId, text, extra = {}) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      ...extra,
    });
  }

  async editMessageText(chatId, messageId, text, extra = {}) {
    return this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...extra,
    });
  }

  async answerCallbackQuery(callbackQueryId, text) {
    return this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: false,
    });
  }

  async sendChatAction(chatId, action) {
    return this.call("sendChatAction", {
      chat_id: chatId,
      action,
    });
  }
}

function jsonRpcIdKey(value) {
  if (value == null) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function makeError(message) {
  return message instanceof Error ? message : new Error(String(message || "Unknown error"));
}

function formatRuntimeError(error) {
  const message = coerceTrimmedString(error && error.message);
  return message || "Unknown runtime error";
}

function isMessageNotModifiedError(error) {
  return /message is not modified/i.test(String(error && error.message || ""));
}

class CodexRuntime extends EventEmitter {
  constructor({ userId }) {
    super();
    this.userId = normalizeUserId(userId);
    this.preferences = getUserPreference(this.userId);
    this.cwd = this.resolveInitialWorkspace(this.preferences.cwd);
    this.model = this.resolveInitialModel(this.preferences.model);
    this.mode = this.resolveInitialMode(this.preferences.mode);
    this.accessMode = this.resolveInitialAccessMode(this.preferences.accessMode);
    this.currentThreadId = null;
    this.activeTurnId = null;
    this.threadStatus = "idle";
    this.sessionPath = null;
    this.nextRequestId = 1;
    this.pendingRequests = new Map();
    this.runningTurns = new Map();
    this.pendingApprovals = [];
    this.pendingApprovalLookup = new Map();
    this.deltaBuffers = new Map();
    this.threadIdByTurnId = new Map();
    this.closed = false;
    this.initialized = false;
    this.initializedPromise = null;
    this.transport = createCodexTransport({ env: process.env });
    this.transport.onMessage((rawMessage) => this.handleRawMessage(rawMessage));
    this.transport.onError((error) => this.handleTransportError(error));
    this.transport.onClose((code, signal) => this.handleTransportClose(code, signal));
    updateUserPreference(this.userId, {
      cwd: this.cwd,
      model: this.model,
      mode: this.mode,
      accessMode: this.accessMode,
      recentWorkspaces: buildRecentWorkspaces(this.preferences.recentWorkspaces, this.cwd),
    });
  }

  resolveInitialWorkspace(candidate) {
    const raw = coerceTrimmedString(candidate);
    if (raw && fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      return path.resolve(raw);
    }
    return process.cwd();
  }

  resolveInitialModel(candidate) {
    const normalized = coerceTrimmedString(candidate);
    if (MODEL_OPTIONS.some((option) => option.id === normalized)) {
      return normalized;
    }
    return MODEL_OPTIONS[0].id;
  }

  resolveInitialMode(candidate) {
    const normalized = coerceTrimmedString(candidate);
    if (MODE_OPTIONS.some((option) => option.id === normalized)) {
      return normalized;
    }
    return MODE_OPTIONS[0].id;
  }

  resolveInitialAccessMode(candidate) {
    return getAccessModeOption(candidate).id;
  }

  isClosed() {
    return this.closed;
  }

  async ensureInitialized() {
    if (this.initialized) {
      return;
    }
    if (!this.initializedPromise) {
      this.initializedPromise = (async () => {
        await this.request("initialize", {
          clientInfo: {
            name: "telegram-codex-bridge",
            version: "0.1.0",
          },
          capabilities: {
            experimentalApi: true,
          },
        });
        this.notify("initialized");
        this.initialized = true;
      })();
    }
    return this.initializedPromise;
  }

  notify(method, params = undefined) {
    if (this.closed) {
      throw new Error("Runtime transport is closed.");
    }
    const message = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      message.params = params;
    }
    this.transport.send(JSON.stringify(message));
  }

  sendResponse(id, result) {
    if (this.closed) {
      throw new Error("Runtime transport is closed.");
    }
    this.transport.send(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result,
    }));
  }

  sendError(id, code, message) {
    if (this.closed) {
      throw new Error("Runtime transport is closed.");
    }
    this.transport.send(JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
      },
    }));
  }

  request(method, params = {}, timeoutMs = TURN_TIMEOUT_MS) {
    if (this.closed) {
      return Promise.reject(new Error("Runtime transport is closed."));
    }
    const id = this.nextRequestId++;
    const message = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(jsonRpcIdKey(id));
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);

      this.pendingRequests.set(jsonRpcIdKey(id), {
        resolve,
        reject,
        timeout,
        method,
      });

      try {
        this.transport.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timeout);
        this.pendingRequests.delete(jsonRpcIdKey(id));
        reject(makeError(error));
      }
    });
  }

  getStatus() {
    return {
      model: this.model,
      mode: this.mode,
      accessMode: this.accessMode,
      threadId: this.currentThreadId,
      turnId: this.activeTurnId,
      cwd: this.cwd,
      sessionPath: this.sessionPath,
      pendingApprovals: this.pendingApprovals.length,
      threadStatus: this.threadStatus,
    };
  }

  buildThreadStartParams() {
    return {
      cwd: this.cwd,
      model: this.model,
    };
  }

  shouldFallbackFromSandboxPolicy(error) {
    const code = Number(error && error.code);
    if (code !== -32602 && code !== -32600) {
      return false;
    }

    const loweredMessage = String(error && error.message || "").toLowerCase();
    if (loweredMessage.includes("thread not found") || loweredMessage.includes("unknown thread")) {
      return false;
    }

    return loweredMessage.includes("invalid params")
      || loweredMessage.includes("invalid param")
      || loweredMessage.includes("unknown field")
      || loweredMessage.includes("unexpected field")
      || loweredMessage.includes("unrecognized field")
      || loweredMessage.includes("failed to parse")
      || loweredMessage.includes("unsupported");
  }

  shouldRetryWithApprovalPolicyFallback(error) {
    const code = Number(error && error.code);
    if (code !== -32602 && code !== -32600) {
      return false;
    }
    const loweredMessage = String(error && error.message || "").toLowerCase();
    return loweredMessage.includes("approvalpolicy")
      || loweredMessage.includes("approval_policy")
      || loweredMessage.includes("unknown field")
      || loweredMessage.includes("unexpected field")
      || loweredMessage.includes("unrecognized field")
      || loweredMessage.includes("invalid params")
      || loweredMessage.includes("failed to parse")
      || loweredMessage.includes("unsupported");
  }

  async requestWithApprovalPolicyFallback(method, baseParams = {}, timeoutMs = TURN_TIMEOUT_MS) {
    const option = getAccessModeOption(this.accessMode);
    let lastError = null;

    for (let index = 0; index < option.approvalPolicies.length; index += 1) {
      const approvalPolicy = option.approvalPolicies[index];
      const params = {
        ...baseParams,
        approvalPolicy,
      };
      try {
        return await this.request(method, params, timeoutMs);
      } catch (error) {
        lastError = error;
        const hasMorePolicies = index < option.approvalPolicies.length - 1;
        if (hasMorePolicies && this.shouldRetryWithApprovalPolicyFallback(error)) {
          appendLog(`approval_policy_fallback user=${this.userId} method=${method} policy=${approvalPolicy}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`${method} failed with approvalPolicy fallback.`);
  }

  async requestWithSandboxFallback(method, baseParams = {}, timeoutMs = TURN_TIMEOUT_MS) {
    const option = getAccessModeOption(this.accessMode);
    try {
      return await this.requestWithApprovalPolicyFallback(
        method,
        {
          ...baseParams,
          sandboxPolicy: option.sandboxPolicy,
        },
        timeoutMs
      );
    } catch (error) {
      if (!this.shouldFallbackFromSandboxPolicy(error)) {
        throw error;
      }
      appendLog(`sandbox_policy_fallback user=${this.userId} method=${method}`);
    }

    try {
      return await this.requestWithApprovalPolicyFallback(
        method,
        {
          ...baseParams,
          sandbox: option.sandboxLegacy,
        },
        timeoutMs
      );
    } catch (error) {
      if (!this.shouldFallbackFromSandboxPolicy(error)) {
        throw error;
      }
      appendLog(`sandbox_legacy_fallback user=${this.userId} method=${method}`);
    }

    return this.requestWithApprovalPolicyFallback(method, baseParams, timeoutMs);
  }

  buildTurnStartParams(threadId, prompt) {
    const params = {
      threadId,
      model: this.model,
      input: [
        {
          type: "text",
          text: String(prompt),
        },
      ],
    };

    if (this.mode === "plan") {
      params.collaborationMode = {
        mode: "plan",
        settings: {
          model: this.model,
          reasoning_effort: null,
          developer_instructions: null,
        },
      };
    }

    return params;
  }

  async ensureThread() {
    if (this.currentThreadId) {
      return this.currentThreadId;
    }
    const thread = await this.newSession();
    return thread.id;
  }

  async newSession() {
    await this.ensureInitialized();
    const result = await this.requestWithSandboxFallback("thread/start", this.buildThreadStartParams());
    const thread = result && result.thread;
    const threadId = coerceTrimmedString(thread && thread.id);
    if (!threadId) {
      throw new Error("thread/start response missing thread id.");
    }

    this.currentThreadId = threadId;
    this.activeTurnId = null;
    this.threadStatus = thread && thread.status && thread.status.type || "idle";
    this.sessionPath = coerceTrimmedString(thread && thread.path) || this.sessionPath;
    this.deltaBuffers.clear();
    updateUserPreference(this.userId, {
      cwd: this.cwd,
      model: this.model,
      mode: this.mode,
      accessMode: this.accessMode,
      threadId,
      sessionPath: this.sessionPath,
      recentWorkspaces: buildRecentWorkspaces(getUserPreference(this.userId).recentWorkspaces, this.cwd),
    });
    return { id: threadId, thread };
  }

  async setModel(model) {
    if (!MODEL_OPTIONS.some((option) => option.id === model)) {
      throw new Error(`Unsupported model: ${model}`);
    }
    this.model = model;
    updateUserPreference(this.userId, { model });
  }

  async setMode(mode) {
    if (!MODE_OPTIONS.some((option) => option.id === mode)) {
      throw new Error(`Unsupported mode: ${mode}`);
    }
    this.mode = mode;
    updateUserPreference(this.userId, { mode });
  }

  async setAccessMode(accessMode) {
    const normalized = getAccessModeOption(accessMode).id;
    this.accessMode = normalized;
    updateUserPreference(this.userId, { accessMode: normalized });
  }

  makeWorkspaceChoices() {
    const preferences = getUserPreference(this.userId);
    const candidates = [
      this.cwd,
      ...(Array.isArray(preferences.recentWorkspaces) ? preferences.recentWorkspaces : []),
      process.cwd(),
      path.join(process.cwd(), "remodex"),
      path.join(process.cwd(), "telegram-codex-bridge"),
    ];

    return candidates
      .map((candidate) => coerceTrimmedString(candidate))
      .filter((candidate, index, arr) => candidate && arr.indexOf(candidate) === index)
      .map((candidate) => path.resolve(candidate))
      .filter((candidate, index, arr) => arr.indexOf(candidate) === index)
      .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
      .slice(0, 8);
  }

  async setWorkspace(workspacePath) {
    const normalized = this.resolveWorkspacePath(workspacePath);
    this.cwd = normalized;
    this.currentThreadId = null;
    this.activeTurnId = null;
    updateUserPreference(this.userId, {
      cwd: normalized,
      recentWorkspaces: buildRecentWorkspaces(getUserPreference(this.userId).recentWorkspaces, normalized),
    });
    return this.newSession();
  }

  resolveWorkspacePath(workspacePath) {
    const raw = coerceTrimmedString(workspacePath);
    if (!raw) {
      throw new Error("Workspace path is required.");
    }

    const resolved = path.isAbsolute(raw)
      ? path.resolve(raw)
      : path.resolve(this.cwd || process.cwd(), raw);

    if (!fs.existsSync(resolved)) {
      throw new Error(`Workspace does not exist: ${resolved}`);
    }
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`Workspace is not a directory: ${resolved}`);
    }
    return resolved;
  }

  async sendUserText(text) {
    const prompt = coerceTrimmedString(text);
    if (!prompt) {
      throw new Error("Prompt cannot be empty.");
    }

    await this.ensureInitialized();
    const threadId = await this.ensureThread();
    if (this.activeTurnId) {
      throw new Error("A turn is already running. Use /stop before sending another message.");
    }

    const result = await this.requestWithSandboxFallback("turn/start", this.buildTurnStartParams(threadId, prompt), 30_000);
    const turnId = coerceTrimmedString(result && result.turn && result.turn.id);
    if (!turnId) {
      throw new Error("turn/start response missing turn id.");
    }

    this.activeTurnId = turnId;
    this.threadIdByTurnId.set(turnId, threadId);
    this.ensureTurnDeferred(turnId);
    return turnId;
  }

  ensureTurnDeferred(turnId) {
    if (this.runningTurns.has(turnId)) {
      return this.runningTurns.get(turnId);
    }

    let resolveTurn;
    let rejectTurn;
    const promise = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const deferred = {
      promise,
      resolve: resolveTurn,
      reject: rejectTurn,
    };
    this.runningTurns.set(turnId, deferred);
    return deferred;
  }

  waitForTurn(turnId, timeoutMs = TURN_TIMEOUT_MS) {
    const deferred = this.ensureTurnDeferred(turnId);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Turn ${turnId} timed out.`));
      }, timeoutMs);
      deferred.promise.then((value) => {
        clearTimeout(timeout);
        resolve(value);
      }).catch((error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  async stopActiveTurn() {
    if (!this.currentThreadId || !this.activeTurnId) {
      return false;
    }
    await this.request("turn/interrupt", {
      threadId: this.currentThreadId,
      turnId: this.activeTurnId,
    }, 15_000);
    return true;
  }

  async readThread(threadId = this.currentThreadId) {
    const normalized = coerceTrimmedString(threadId);
    if (!normalized) {
      throw new Error("No thread is available.");
    }
    const result = await this.request("thread/read", {
      threadId: normalized,
      includeTurns: true,
    }, 20_000);
    return result && result.thread;
  }

  extractLatestAssistantText(thread) {
    const turns = Array.isArray(thread && thread.turns) ? thread.turns : [];
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const items = Array.isArray(turns[index] && turns[index].items) ? turns[index].items : [];
      for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
        const item = items[itemIndex];
        if (item && item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          return item.text.trim();
        }
      }
    }
    return "";
  }

  respondToApproval(approvalKey, decision) {
    const entry = this.pendingApprovalLookup.get(String(approvalKey || ""));
    if (!entry) {
      throw new Error("Approval request no longer exists.");
    }
    this.sendResponse(entry.requestId, {
      decision,
    });
    this.removePendingApprovalByKey(entry.key);
  }

  rejectUnsupportedRequest(requestId, message) {
    this.sendError(requestId, -32601, message);
  }

  shutdown() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Runtime shutdown."));
    }
    this.pendingRequests.clear();
    for (const deferred of this.runningTurns.values()) {
      deferred.reject(new Error("Runtime shutdown."));
    }
    this.runningTurns.clear();
    try {
      this.transport.shutdown();
    } catch (error) {
      appendLog(`runtime_shutdown_error user=${this.userId} error=${formatRuntimeError(error)}`);
    }
  }

  handleTransportError(error) {
    appendLog(`runtime_error user=${this.userId} error=${formatRuntimeError(error)}`);
    this.emit("error", makeError(error));
  }

  handleTransportClose(code, signal) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const error = new Error(`Codex runtime closed (code=${String(code)}, signal=${String(signal)})`);
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    for (const deferred of this.runningTurns.values()) {
      deferred.reject(error);
    }
    this.runningTurns.clear();
    this.emit("close", { code, signal });
  }

  handleRawMessage(rawMessage) {
    let message;
    try {
      message = JSON.parse(rawMessage);
    } catch (error) {
      appendLog(`runtime_parse_error user=${this.userId} error=${formatRuntimeError(error)} raw=${truncate(rawMessage, 500)}`);
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, "id")) {
      if (message.method) {
        this.handleServerRequest(message);
        return;
      }
      this.handleResponse(message);
      return;
    }

    if (message.method) {
      this.handleNotification(message);
    }
  }

  handleResponse(message) {
    const key = jsonRpcIdKey(message.id);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingRequests.delete(key);

    if (message.error) {
      const rpcError = new Error(coerceTrimmedString(message.error.message) || `RPC ${pending.method} failed.`);
      rpcError.code = message.error.code;
      pending.reject(rpcError);
      return;
    }
    pending.resolve(message.result);
  }

  handleServerRequest(message) {
    const method = coerceTrimmedString(message.method) || "";
    const params = message.params && typeof message.params === "object" ? message.params : {};
    if (method === "item/tool/requestUserInput" || method === "tool/requestUserInput") {
      this.emit("userInputRequested", {
        requestId: message.id,
        method,
        params,
      });
      this.rejectUnsupportedRequest(
        message.id,
        "Telegram bridge does not support structured user input yet. Continue on desktop."
      );
      return;
    }

    if (method.endsWith("requestApproval")) {
      const approval = {
        key: jsonRpcIdKey(message.id),
        requestId: message.id,
        method,
        threadId: coerceTrimmedString(params.threadId) || this.currentThreadId,
        turnId: coerceTrimmedString(params.turnId) || this.activeTurnId,
        command: coerceTrimmedString(params.command),
        reason: coerceTrimmedString(params.reason),
        params,
      };
      this.removePendingApprovalByKey(approval.key);
      this.pendingApprovals.push(approval);
      this.pendingApprovalLookup.set(approval.key, approval);
      this.emit("approvalRequested", approval);
      return;
    }

    this.rejectUnsupportedRequest(message.id, `Unsupported request method: ${method}`);
  }

  handleNotification(message) {
    const method = coerceTrimmedString(message.method) || "";
    const params = message.params && typeof message.params === "object" ? message.params : {};

    if (method === "thread/started") {
      const thread = params.thread && typeof params.thread === "object" ? params.thread : {};
      const threadId = coerceTrimmedString(thread.id);
      if (threadId) {
        this.currentThreadId = threadId;
      }
      if (coerceTrimmedString(thread.cwd)) {
        this.cwd = path.resolve(thread.cwd);
      }
      this.sessionPath = coerceTrimmedString(thread.path) || this.sessionPath;
      this.threadStatus = thread.status && thread.status.type || this.threadStatus;
      this.emit("statusChanged", this.getStatus());
      return;
    }

    if (method === "thread/status/changed") {
      this.currentThreadId = coerceTrimmedString(params.threadId) || this.currentThreadId;
      this.threadStatus = params.status && params.status.type || this.threadStatus;
      this.emit("statusChanged", this.getStatus());
      return;
    }

    if (method === "turn/started") {
      const turn = params.turn && typeof params.turn === "object" ? params.turn : {};
      const turnId = coerceTrimmedString(turn.id) || coerceTrimmedString(params.turnId);
      const threadId = coerceTrimmedString(params.threadId) || this.currentThreadId;
      if (turnId) {
        this.activeTurnId = turnId;
        this.ensureTurnDeferred(turnId);
        if (threadId) {
          this.threadIdByTurnId.set(turnId, threadId);
        }
        this.emit("turnStarted", { turnId, threadId });
        this.emit("statusChanged", this.getStatus());
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params.item && typeof params.item === "object" ? params.item : {};
      if (item.type && item.type !== "agentMessage" && item.type !== "userMessage" && item.type !== "reasoning") {
        this.emit("itemActivity", {
          phase: method === "item/started" ? "started" : "completed",
          threadId: coerceTrimmedString(params.threadId) || this.currentThreadId,
          turnId: coerceTrimmedString(params.turnId) || this.activeTurnId,
          item,
        });
      }
      if (method === "item/started") {
        return;
      }
    }

    if (method === "item/agentMessage/delta") {
      const turnId = coerceTrimmedString(params.turnId);
      if (!turnId) {
        return;
      }
      const current = this.deltaBuffers.get(turnId) || "";
      const next = `${current}${String(params.delta || "")}`;
      this.deltaBuffers.set(turnId, next);
      this.emit("assistantDelta", {
        threadId: coerceTrimmedString(params.threadId) || this.threadIdByTurnId.get(turnId) || this.currentThreadId,
        turnId,
        itemId: coerceTrimmedString(params.itemId),
        delta: String(params.delta || ""),
        text: next,
      });
      return;
    }

    if (method === "item/completed") {
      const item = params.item && typeof params.item === "object" ? params.item : {};
      const turnId = coerceTrimmedString(params.turnId);
      if (item.type === "agentMessage" && turnId) {
        const text = typeof item.text === "string" ? item.text : this.deltaBuffers.get(turnId) || "";
        this.deltaBuffers.set(turnId, text);
        this.emit("assistantMessageCompleted", {
          threadId: coerceTrimmedString(params.threadId) || this.threadIdByTurnId.get(turnId) || this.currentThreadId,
          turnId,
          itemId: coerceTrimmedString(item.id),
          text,
        });
      }
      return;
    }

    if (method === "serverRequest/resolved") {
      this.removePendingApprovalByKey(jsonRpcIdKey(params.requestId));
      return;
    }

    if (method === "turn/completed") {
      const turn = params.turn && typeof params.turn === "object" ? params.turn : {};
      const turnId = coerceTrimmedString(turn.id) || coerceTrimmedString(params.turnId);
      if (!turnId) {
        return;
      }

      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
      }
      const deferred = this.runningTurns.get(turnId);
      if (deferred) {
        this.runningTurns.delete(turnId);
        if (turn.status === "failed" || turn.error) {
          deferred.reject(new Error(coerceTrimmedString(turn.error && turn.error.message) || "Turn failed."));
        } else {
          deferred.resolve(turn);
        }
      }
      this.emit("turnCompleted", {
        threadId: coerceTrimmedString(params.threadId) || this.threadIdByTurnId.get(turnId) || this.currentThreadId,
        turnId,
        turn,
      });
      this.emit("statusChanged", this.getStatus());
      return;
    }

    if (method.endsWith("/failed")) {
      const turnId = coerceTrimmedString(params.turnId) || this.activeTurnId;
      if (turnId) {
        const deferred = this.runningTurns.get(turnId);
        if (deferred) {
          this.runningTurns.delete(turnId);
          deferred.reject(new Error(coerceTrimmedString(params.message) || `${method} failed.`));
        }
        if (this.activeTurnId === turnId) {
          this.activeTurnId = null;
        }
      }
      this.emit("turnFailed", {
        threadId: coerceTrimmedString(params.threadId) || this.currentThreadId,
        turnId,
        error: coerceTrimmedString(params.message) || `${method} failed.`,
      });
      this.emit("statusChanged", this.getStatus());
    }
  }

  removePendingApprovalByKey(key) {
    const normalized = String(key || "");
    if (!normalized) {
      return;
    }
    this.pendingApprovalLookup.delete(normalized);
    this.pendingApprovals = this.pendingApprovals.filter((entry) => entry.key !== normalized);
  }
}

class LocalMirrorServer {
  constructor(bridge) {
    this.bridge = bridge;
    this.server = null;
    this.clients = new Set();
  }

  async start() {
    if (this.server) {
      return;
    }

    this.server = net.createServer((socket) => this.handleSocket(socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(MIRROR_PORT, MIRROR_HOST);
    });
    appendLog(`mirror_started host=${MIRROR_HOST} port=${MIRROR_PORT}`);
  }

  async stop() {
    for (const socket of this.clients) {
      socket.destroy();
    }
    this.clients.clear();
    if (!this.server) {
      return;
    }
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  handleSocket(socket) {
    socket.setEncoding("utf8");
    socket._buffer = "";
    this.clients.add(socket);
    this.send(socket, {
      type: "hello",
      text: "Connected to Codex mirror console.",
      help: this.buildConsoleHelp(),
    });

    const userId = this.bridge.resolveConsoleUserId();
    if (userId) {
      this.send(socket, {
        type: "status",
        userId,
        status: this.bridge.getStatusSnapshotForUser(userId),
      });
    } else {
      this.send(socket, {
        type: "result",
        text: "No approved Telegram user yet. Pair the bot on Telegram first.",
      });
    }

    socket.on("data", (chunk) => {
      socket._buffer += chunk;
      const lines = socket._buffer.split(/\r?\n/);
      socket._buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        this.handleSocketLine(socket, trimmed).catch((error) => {
          this.send(socket, {
            type: "result",
            text: `Error: ${formatRuntimeError(error)}`,
          });
        });
      }
    });

    socket.on("close", () => {
      this.clients.delete(socket);
    });

    socket.on("error", () => {
      this.clients.delete(socket);
    });
  }

  async handleSocketLine(socket, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.send(socket, {
        type: "result",
        text: "Invalid console payload.",
      });
      return;
    }

    if (message.type === "hello") {
      const userId = this.bridge.resolveConsoleUserId();
      if (userId) {
        this.send(socket, {
          type: "status",
          userId,
          status: this.bridge.getStatusSnapshotForUser(userId),
        });
      }
      return;
    }

    if (message.type === "input") {
      const result = await this.bridge.handleConsoleInput(coerceTrimmedString(message.text) || "");
      if (result && result.text) {
        this.send(socket, {
          type: "result",
          text: result.text,
        });
      }
      if (result && result.userId) {
        this.send(socket, {
          type: "status",
          userId: result.userId,
          status: this.bridge.getStatusSnapshotForUser(result.userId),
        });
      }
    }
  }

  buildConsoleHelp() {
    return [
      "Local mirror commands:",
      "/status",
      "/accounts",
      "/switch_acc <number|accountId>",
      "/workspace",
      "/set_workspace D:\\path\\to\\project",
      "/new_session",
      "/restart",
      "/stop",
      "/shutdown",
      "/start",
      "/models",
      "/model <id>",
      "/mode <default|plan>",
      "/permission",
      "/permission <default|full_access>",
      "/help",
      "",
      "Any other text is sent to the shared Codex runtime.",
    ].join("\n");
  }

  send(socket, payload) {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(payload)}\n`);
    }
  }

  broadcast(payload) {
    for (const socket of this.clients) {
      this.send(socket, payload);
    }
  }

  broadcastStatus(userId, status) {
    this.broadcast({
      type: "status",
      userId,
      status,
    });
  }

  broadcastEvent(userId, kind, text, extra = {}) {
    this.broadcast({
      type: "event",
      userId,
      kind,
      text,
      ...extra,
    });
  }
}

class TelegramCodexBridge {
  constructor({ token }) {
    this.api = new TelegramApi(token);
    this.offset = 0;
    this.stopping = false;
    this.runtimes = new Map();
    this.lastActiveUserId = null;
    this.consoleServer = new LocalMirrorServer(this);
  }

  getExistingRuntime(userId) {
    const normalized = normalizeUserId(userId);
    const existing = this.runtimes.get(normalized);
    if (!existing) {
      return null;
    }
    if (existing.isClosed()) {
      this.runtimes.delete(normalized);
      return null;
    }
    return existing;
  }

  getRuntime(userId) {
    const normalized = normalizeUserId(userId);
    const existing = this.getExistingRuntime(normalized);
    if (existing) {
      return existing;
    }

    const runtime = new CodexRuntime({ userId: normalized });
    runtime.on("approvalRequested", (approval) => {
      this.consoleServer.broadcastEvent(
        normalized,
        "approval",
        `Approval required: ${approval.method}${approval.command ? ` | ${approval.command}` : ""}${approval.reason ? ` | ${approval.reason}` : ""}`,
        { approval }
      );
      this.sendApprovalPrompt(normalized, approval).catch((error) => {
        appendLog(`approval_prompt_error user=${normalized} error=${formatRuntimeError(error)}`);
      });
    });
    runtime.on("userInputRequested", () => {
      this.consoleServer.broadcastEvent(
        normalized,
        "userInputRequested",
        "Runtime requested structured user input. Continue on desktop."
      );
      this.sendUnsupportedPlanPrompt(normalized).catch((error) => {
        appendLog(`user_input_prompt_error user=${normalized} error=${formatRuntimeError(error)}`);
      });
    });
    runtime.on("statusChanged", (status) => {
      this.consoleServer.broadcastStatus(normalized, status);
    });
    runtime.on("turnStarted", (event) => {
      this.consoleServer.broadcastEvent(
        normalized,
        "turnStarted",
        `Turn started | thread=${shortId(event.threadId)} | turn=${shortId(event.turnId)}`
      );
    });
    runtime.on("assistantMessageCompleted", (event) => {
      this.consoleServer.broadcastEvent(
        normalized,
        "assistant",
        event.text || "(empty assistant response)",
        { turnId: event.turnId }
      );
    });
    runtime.on("itemActivity", (event) => {
      this.consoleServer.broadcastEvent(
        normalized,
        "itemActivity",
        `${event.phase}: ${event.item.type} | ${safeJson(event.item)}`,
        { turnId: event.turnId }
      );
    });
    runtime.on("error", (error) => {
      this.consoleServer.broadcastEvent(normalized, "runtimeError", `Runtime error: ${formatRuntimeError(error)}`);
      appendLog(`runtime_event_error user=${normalized} error=${formatRuntimeError(error)}`);
    });
    runtime.on("close", () => {
      this.consoleServer.broadcastEvent(normalized, "runtimeClosed", "Runtime closed.");
      appendLog(`runtime_closed user=${normalized}`);
    });
    this.runtimes.set(normalized, runtime);
    return runtime;
  }

  rememberActiveUser(userId) {
    const normalized = normalizeUserId(userId);
    if (normalized) {
      this.lastActiveUserId = normalized;
    }
  }

  resolveConsoleUserId() {
    if (this.lastActiveUserId && isApprovedUser(this.lastActiveUserId)) {
      return this.lastActiveUserId;
    }
    const state = loadState();
    return normalizeUserId(state.approvedUserIds[0]) || null;
  }

  isPaused() {
    return isBridgePaused();
  }

  getStatusSnapshotForUser(userId) {
    const runtime = this.getExistingRuntime(userId);
    if (runtime) {
      return {
        ...runtime.getStatus(),
        bridgePaused: false,
      };
    }
    return buildStoredStatus(userId);
  }

  makeWorkspaceChoicesForUser(userId) {
    const currentStatus = this.getStatusSnapshotForUser(userId);
    const preferences = getUserPreference(userId);
    const candidates = [
      currentStatus.cwd,
      ...(Array.isArray(preferences.recentWorkspaces) ? preferences.recentWorkspaces : []),
      process.cwd(),
      path.join(process.cwd(), "remodex"),
      path.join(process.cwd(), "telegram-codex-bridge"),
    ];

    return candidates
      .map((candidate) => coerceTrimmedString(candidate))
      .filter((candidate, index, arr) => candidate && arr.indexOf(candidate) === index)
      .map((candidate) => path.resolve(candidate))
      .filter((candidate, index, arr) => arr.indexOf(candidate) === index)
      .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
      .slice(0, 8);
  }

  buildPausedTextForUser(userId) {
    const status = this.getStatusSnapshotForUser(userId);
    return [
      "Bot dang tam dung. Gui /start de bat lai.",
      `Workspace hien tai: ${status.cwd}`,
      `Model: ${status.model}`,
      `Mode: ${status.mode}`,
      `Permission: ${status.accessMode || "default"}`,
    ].join("\n");
  }

  async buildStatusTextForUser(userId) {
    this.rememberActiveUser(userId);
    let accountContext = null;
    try {
      accountContext = resolveActiveCodexManagerAccount();
    } catch (error) {
      appendLog(`codex_manager_status_error error=${formatRuntimeError(error)}`);
    }
    const status = this.getStatusSnapshotForUser(userId);
    const lines = [];
    if (status.bridgePaused) {
      lines.push("Bot dang tam dung. Gui /start de bat lai.");
      lines.push("");
    }
    lines.push(formatStatusText(status, accountContext));
    return lines.join("\n");
  }

  listAccountsForUser() {
    try {
      const state = loadCodexManagerState();
      if (!state) {
        return {
          activeAccountId: null,
          accounts: [],
        };
      }
      return {
        activeAccountId: state.activeAccountId,
        accounts: state.accounts,
      };
    } catch (error) {
      appendLog(`codex_manager_accounts_error error=${formatRuntimeError(error)}`);
      return {
        activeAccountId: null,
        accounts: [],
      };
    }
  }

  resolveAccountSelection(selector) {
    const normalized = coerceTrimmedString(selector);
    if (!normalized) {
      throw new Error("Account selector is required.");
    }

    const { accounts } = this.listAccountsForUser();
    if (accounts.length === 0) {
      throw new Error("Khong co account nao trong Codex Manager.");
    }

    const numericIndex = Number(normalized);
    if (Number.isInteger(numericIndex) && numericIndex >= 1 && numericIndex <= accounts.length) {
      return accounts[numericIndex - 1];
    }

    const exact = accounts.find((account) => account.id === normalized);
    if (exact) {
      return exact;
    }

    throw new Error(`Khong tim thay account: ${normalized}`);
  }

  async setModelForUser(userId, model) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    await runtime.setModel(model);
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return `Model hien tai: ${runtime.model}`;
  }

  async setModeForUser(userId, mode) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    await runtime.setMode(mode);
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return `Mode hien tai: ${runtime.mode}`;
  }

  async setAccessModeForUser(userId, accessMode) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    await runtime.setAccessMode(accessMode);
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return `Permission hien tai: ${runtime.accessMode}`;
  }

  async setWorkspaceForUser(userId, workspacePath) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    const session = await runtime.setWorkspace(workspacePath);
    const text = [
      "Da doi workspace.",
      `Workspace: ${runtime.cwd}`,
      `Session moi: ${session.id}`,
      `Session file: ${runtime.sessionPath || "unknown"}`,
    ].join("\n");
    this.consoleServer.broadcastEvent(userId, "workspaceChanged", text);
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return text;
  }

  async newSessionForUser(userId) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    const session = await runtime.newSession();
    const text = [
      "Da tao session moi.",
      `Thread: ${session.id}`,
      `Workspace: ${runtime.cwd}`,
      `Session file: ${runtime.sessionPath || "unknown"}`,
    ].join("\n");
    this.consoleServer.broadcastEvent(userId, "newSession", text);
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return text;
  }

  async restartRuntimeForUser(userId, reason = null) {
    this.rememberActiveUser(userId);
    const normalized = normalizeUserId(userId);
    const existing = this.runtimes.get(normalized);
    if (existing) {
      existing.shutdown();
      this.runtimes.delete(normalized);
    }
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await sleep(attempt === 1 ? 400 : 1200);
      const runtime = this.getRuntime(userId);
      try {
        const session = await runtime.newSession();
        const text = [
          "Da restart runtime.",
          reason ? `Ly do: ${reason}` : null,
          `Workspace: ${runtime.cwd}`,
          `Mode: ${runtime.mode}`,
          `Permission: ${runtime.accessMode}`,
          `Thread moi: ${session.id}`,
          `Session file: ${runtime.sessionPath || "unknown"}`,
        ].filter(Boolean).join("\n");

        this.consoleServer.broadcastEvent(userId, "runtimeRestarted", text);
        this.consoleServer.broadcastStatus(userId, runtime.getStatus());
        return text;
      } catch (error) {
        lastError = error;
        appendLog(`runtime_restart_retry user=${normalized} attempt=${attempt} error=${formatRuntimeError(error)}`);
        runtime.shutdown();
        this.runtimes.delete(normalized);
      }
    }
    throw lastError || new Error("Failed to restart runtime.");
  }

  async pauseBridge(userId) {
    this.rememberActiveUser(userId);
    const normalized = normalizeUserId(userId);
    if (this.isPaused()) {
      return this.buildPausedTextForUser(userId);
    }

    const status = this.getStatusSnapshotForUser(userId);

    for (const runtime of this.runtimes.values()) {
      try {
        await runtime.stopActiveTurn();
      } catch (error) {
        appendLog(`pause_stop_turn_error user=${runtime.userId} error=${formatRuntimeError(error)}`);
      }
    }

    for (const runtime of this.runtimes.values()) {
      runtime.shutdown();
    }
    this.runtimes.clear();

    setBridgePauseState(true, normalized);

    const text = [
      "Bot da tam dung.",
      "Gui /start de bat lai.",
      `Workspace cuoi: ${status.cwd}`,
      `Model: ${status.model}`,
      `Permission: ${status.accessMode || "default"}`,
    ].join("\n");

    this.consoleServer.broadcastEvent(normalized, "bridgePaused", text);
    this.consoleServer.broadcastStatus(normalized, this.getStatusSnapshotForUser(userId));
    return text;
  }

  async resumeBridgeForUser(userId) {
    this.rememberActiveUser(userId);
    const normalized = normalizeUserId(userId);
    const previousPauseState = getBridgePauseState();
    if (!previousPauseState.enabled) {
      return this.replyMainMenuText(userId);
    }

    setBridgePauseState(false);

    try {
      const runtime = this.getRuntime(userId);
      const session = await runtime.newSession();
      const text = [
        "Bot da bat lai.",
        `Workspace hien tai: ${runtime.cwd}`,
        `Model: ${runtime.model}`,
        `Mode: ${runtime.mode}`,
        `Permission: ${runtime.accessMode || "default"}`,
        `Thread moi: ${session.id}`,
        `Session file: ${runtime.sessionPath || "unknown"}`,
        "Gui /menu de mo menu.",
      ].join("\n");

      this.consoleServer.broadcastEvent(normalized, "bridgeResumed", text);
      this.consoleServer.broadcastStatus(normalized, runtime.getStatus());
      return text;
    } catch (error) {
      appendLog(`bridge_resume_error user=${normalized} error=${formatRuntimeError(error)}`);
      setBridgePauseState(true, previousPauseState.pausedBy || normalized);
      const runtime = this.getExistingRuntime(userId);
      if (runtime) {
        runtime.shutdown();
        this.runtimes.delete(normalized);
      }
      throw error;
    }
  }

  replyMainMenuText(userId) {
    const status = this.getStatusSnapshotForUser(userId);
    let accountContext = null;
    try {
      accountContext = resolveActiveCodexManagerAccount();
    } catch (error) {
      appendLog(`codex_manager_menu_error error=${formatRuntimeError(error)}`);
    }
    const accountLabel = accountContext && accountContext.activeAccount
      ? accountContext.activeAccount.label
      : "none";

    if (this.isPaused()) {
      return [
        "Bot dang tam dung.",
        "Gui /start de bat lai.",
        `Workspace: ${status.cwd}`,
        `Model: ${status.model}`,
        `Mode: ${status.mode}`,
        `Permission: ${status.accessMode || "default"}`,
        `Account: ${accountLabel}`,
      ].join("\n");
    }

    return [
      "Menu san sang.",
      `Workspace: ${status.cwd}`,
      `Model: ${status.model}`,
      `Mode: ${status.mode}`,
      `Permission: ${status.accessMode || "default"}`,
      `Account: ${accountLabel}`,
      "",
      "Gui prompt truc tiep de noi chuyen voi Codex CLI.",
    ].join("\n");
  }

  async switchAccountForUser(userId, selector) {
    this.rememberActiveUser(userId);
    const account = this.resolveAccountSelection(selector);
    const result = await runCodexManagerHelper("switch", [account.id]);
    const switchedAccount = result && result.account ? result.account : account;
    const restartText = await this.restartRuntimeForUser(userId, `doi account sang ${switchedAccount.label}`);
    const text = [
      `Da doi account sang: ${switchedAccount.label}`,
      `Email/ID: ${switchedAccount.accountEmail || switchedAccount.accountId || "unknown"}`,
      "",
      restartText,
    ].join("\n");
    this.consoleServer.broadcastEvent(userId, "accountSwitched", text);
    return text;
  }

  async stopForUser(userId) {
    this.rememberActiveUser(userId);
    const runtime = this.getRuntime(userId);
    const didStop = await runtime.stopActiveTurn();
    this.consoleServer.broadcastStatus(userId, runtime.getStatus());
    return didStop ? "Da gui lenh dung turn hien tai." : "Khong co turn nao dang chay.";
  }

  async handleConsoleInput(text) {
    const input = coerceTrimmedString(text);
    if (!input) {
      return { text: null };
    }

    const userId = this.resolveConsoleUserId();
    if (!userId) {
      return {
        text: "Chua co Telegram user nao duoc pair. Hay pair bot tren Telegram truoc.",
        userId: null,
      };
    }

    this.rememberActiveUser(userId);

    if (input === "/help") {
      return { text: this.consoleServer.buildConsoleHelp(), userId };
    }
    if (input === "/start") {
      if (this.isPaused()) {
        return { text: await this.resumeBridgeForUser(userId), userId };
      }
      return { text: this.replyMainMenuText(userId), userId };
    }
    if (input === "/shutdown") {
      return { text: await this.pauseBridge(userId), userId };
    }
    if (input === "/status") {
      return { text: await this.buildStatusTextForUser(userId), userId };
    }
    if (input === "/accounts") {
      const state = this.listAccountsForUser();
      return {
        text: formatAccountsText(state.accounts, state.activeAccountId),
        userId,
      };
    }
    if (input === "/workspace") {
      return {
        text: formatWorkspaceText(this.getStatusSnapshotForUser(userId).cwd, this.makeWorkspaceChoicesForUser(userId)),
        userId,
      };
    }
    if (this.isPaused()) {
      return {
        text: this.buildPausedTextForUser(userId),
        userId,
      };
    }
    if (input.startsWith("/set_workspace ")) {
      return {
        text: await this.setWorkspaceForUser(userId, input.slice("/set_workspace ".length)),
        userId,
      };
    }
    if (input === "/new_session") {
      return {
        text: await this.newSessionForUser(userId),
        userId,
      };
    }
    if (input === "/restart") {
      return {
        text: await this.restartRuntimeForUser(userId),
        userId,
      };
    }
    if (input === "/stop") {
      return {
        text: await this.stopForUser(userId),
        userId,
      };
    }
    if (input === "/models") {
      return {
        text: `Models:\n${MODEL_OPTIONS.map((option) => `- ${option.id}`).join("\n")}`,
        userId,
      };
    }
    if (input.startsWith("/model ")) {
      return {
        text: await this.setModelForUser(userId, input.slice("/model ".length).trim()),
        userId,
      };
    }
    if (input === "/mode") {
      return {
        text: `Modes:\n${MODE_OPTIONS.map((option) => `- ${option.id}`).join("\n")}`,
        userId,
      };
    }
    if (input.startsWith("/mode ")) {
      return {
        text: await this.setModeForUser(userId, input.slice("/mode ".length).trim()),
        userId,
      };
    }
    if (input === "/permission") {
      return {
        text: `Permissions:\n${ACCESS_MODE_OPTIONS.map((option) => `- ${option.id}: ${option.description}`).join("\n")}`,
        userId,
      };
    }
    if (input.startsWith("/permission ")) {
      return {
        text: await this.setAccessModeForUser(userId, input.slice("/permission ".length).trim()),
        userId,
      };
    }
    if (input.startsWith("/switch_acc ")) {
      return {
        text: await this.switchAccountForUser(userId, input.slice("/switch_acc ".length).trim()),
        userId,
      };
    }

    this.consoleServer.broadcastEvent(userId, "userPrompt", `[Local] ${input}`);
    await this.runTurnForUser(userId, input, { chatId: null, origin: "console" });
    return { text: null, userId };
  }

  async start() {
    syncFlagFile(PAUSED_FLAG_FILE, this.isPaused(), JSON.stringify(getBridgePauseState(), null, 2));
    syncFlagFile(SHUTDOWN_FLAG_FILE, false);
    const me = await this.api.getMe();
    await this.api.setMyCommands();
    await this.consoleServer.start();
    appendLog(`bot_started username=${me.username || ""} id=${me.id}`);

    while (!this.stopping) {
      try {
        const updates = await this.api.getUpdates(this.offset);
        for (const update of updates) {
          this.offset = Math.max(this.offset, Number(update.update_id) + 1);
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (this.stopping) {
          break;
        }
        appendLog(`poll_error error=${formatRuntimeError(error)}`);
        await sleep(3000);
      }
    }
  }

  async stop() {
    this.stopping = true;
    syncFlagFile(SHUTDOWN_FLAG_FILE, true, new Date().toISOString());
    await this.consoleServer.stop();
    for (const runtime of this.runtimes.values()) {
      runtime.shutdown();
    }
    this.runtimes.clear();
  }

  async handleUpdate(update) {
    if (update.message) {
      await this.handleMessage(update.message);
      return;
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
    }
  }

  async handleMessage(message) {
    const chatId = message && message.chat && message.chat.id;
    const userId = normalizeUserId(message && message.from && message.from.id);
    const text = coerceTrimmedString(message && message.text);

    if (!chatId || !userId || !text) {
      return;
    }

    setChatBinding(userId, chatId);
    this.rememberActiveUser(userId);

    if (text === MENU_LABELS.status) {
      await this.replyStatus(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.models) {
      await this.replyModels(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.mode) {
      await this.replyModes(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.permission) {
      await this.replyPermissions(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.workspace) {
      await this.replyWorkspaces(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.accounts) {
      await this.replyAccounts(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.newSession) {
      await this.replyNewSession(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.restart) {
      await this.replyRestart(chatId, userId);
      return;
    }
    if (text === MENU_LABELS.help || text === MENU_LABELS.menu) {
      await this.replyMainMenu(chatId, userId);
      return;
    }

    if (text.startsWith("/")) {
      await this.handleCommand(chatId, userId, text);
      return;
    }

    if (this.isPaused()) {
      await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }

    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }

    await this.runTurnForUser(userId, text, { chatId, origin: "telegram" });
  }

  async handleCommand(chatId, userId, text) {
    const [command] = text.split(/\s+/);
    const argument = text.slice(command.length).trim();

    switch (command.toLowerCase()) {
    case "/start":
      if (isApprovedUser(userId) && this.isPaused()) {
        await this.api.sendMessage(chatId, await this.resumeBridgeForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      if (isApprovedUser(userId)) {
        await this.replyMainMenu(chatId, userId);
      } else {
        await this.api.sendMessage(chatId, [
          "Bot nay dieu khien Codex CLI tren may local.",
          "De bat dau, gui /pair de lay ma pair.",
        ].join("\n"), {
          reply_markup: buildReplyKeyboard(),
        });
      }
      return;
    case "/menu":
      await this.replyMainMenu(chatId, userId);
      return;
    case "/help":
      await this.replyHelp(chatId, userId);
      return;
    case "/pair":
      if (isApprovedUser(userId)) {
        await this.api.sendMessage(chatId, "Tai khoan nay da pair. Gui /menu de mo menu.", {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      {
        const code = registerPairingCode(userId);
        await this.api.sendMessage(chatId, [
          `Ma pair cua ban: ${code}`,
          "",
          "Tren may local, chay:",
          `approve-pair.cmd ${code}`,
        ].join("\n"), {
          reply_markup: buildReplyKeyboard(),
        });
      }
      return;
    case "/status":
      await this.replyStatus(chatId, userId);
      return;
    case "/models":
      await this.replyModels(chatId, userId);
      return;
    case "/mode":
      await this.replyModes(chatId, userId);
      return;
    case "/permission":
      if (!await this.ensureApproved(chatId, userId, true)) {
        return;
      }
      if (this.isPaused()) {
        if (!argument) {
          await this.replyPermissions(chatId, userId);
        } else {
          await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
            reply_markup: buildReplyKeyboard(),
          });
        }
        return;
      }
      if (!argument) {
        await this.replyPermissions(chatId, userId);
        return;
      }
      await this.api.sendMessage(chatId, await this.setAccessModeForUser(userId, argument), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    case "/workspace":
      await this.replyWorkspaces(chatId, userId);
      return;
    case "/set_workspace":
      if (!await this.ensureApproved(chatId, userId, true)) {
        return;
      }
      if (this.isPaused()) {
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      if (!argument) {
        await this.api.sendMessage(chatId, "Gui theo mau: /set_workspace D:\\duong_dan\\toi\\project");
        return;
      }
      await this.applyWorkspace(chatId, userId, argument);
      return;
    case "/accounts":
      await this.replyAccounts(chatId, userId);
      return;
    case "/switch_acc":
      if (!await this.ensureApproved(chatId, userId, true)) {
        return;
      }
      if (this.isPaused()) {
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      if (!argument) {
        await this.api.sendMessage(chatId, "Gui theo mau: /switch_acc 1");
        return;
      }
      await this.api.sendMessage(chatId, await this.switchAccountForUser(userId, argument), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    case "/new_session":
      if (this.isPaused()) {
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      await this.replyNewSession(chatId, userId);
      return;
    case "/restart":
      if (this.isPaused()) {
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      await this.replyRestart(chatId, userId);
      return;
    case "/stop":
      if (this.isPaused()) {
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      await this.handleStop(chatId, userId);
      return;
    case "/shutdown":
      if (!await this.ensureApproved(chatId, userId, true)) {
        return;
      }
      await this.api.sendMessage(chatId, await this.pauseBridge(userId), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    default:
      await this.api.sendMessage(chatId, "Lenh khong duoc ho tro. Gui /help de xem danh sach lenh.");
    }
  }

  async handleCallbackQuery(query) {
    const chatId = query && query.message && query.message.chat && query.message.chat.id;
    const messageId = query && query.message && query.message.message_id;
    const userId = normalizeUserId(query && query.from && query.from.id);
    const data = coerceTrimmedString(query && query.data);

    if (!chatId || !messageId || !userId || !data) {
      return;
    }

    setChatBinding(userId, chatId);
    this.rememberActiveUser(userId);

    if (!await this.ensureApproved(chatId, userId, false)) {
      await this.api.answerCallbackQuery(query.id, "Gui /pair truoc.");
      return;
    }

    try {
      if (this.isPaused() && !["menu:main", "menu:status", "menu:permission", "menu:accounts"].includes(data)) {
        await this.api.answerCallbackQuery(query.id, "Bot dang tam dung.");
        await this.api.sendMessage(chatId, this.buildPausedTextForUser(userId), {
          reply_markup: buildReplyKeyboard(),
        });
        return;
      }
      if (data === "menu:main") {
        await this.api.answerCallbackQuery(query.id, "Mo menu");
        await this.replyMainMenu(chatId, userId);
        return;
      }
      if (data === "menu:status") {
        await this.api.answerCallbackQuery(query.id, "Cap nhat status");
        await this.replyStatus(chatId, userId);
        return;
      }
      if (data === "menu:permission") {
        await this.api.answerCallbackQuery(query.id, "Mo menu permission");
        await this.replyPermissions(chatId, userId);
        return;
      }
      if (data === "menu:accounts") {
        await this.api.answerCallbackQuery(query.id, "Mo danh sach account");
        await this.replyAccounts(chatId, userId);
        return;
      }
      if (data === "menu:restart") {
        await this.api.answerCallbackQuery(query.id, "Restart runtime");
        await this.replyRestart(chatId, userId);
        return;
      }
      if (data === "menu:workspace_help") {
        await this.api.answerCallbackQuery(query.id, "Nhap /set_workspace <path>");
        await this.api.sendMessage(chatId, "Nhap duong dan theo mau: /set_workspace D:\\duong_dan\\toi\\project");
        return;
      }
      if (data.startsWith("model:")) {
        const model = data.slice("model:".length);
        const text = await this.setModelForUser(userId, model);
        const runtime = this.getRuntime(userId);
        await this.api.answerCallbackQuery(query.id, "Da doi model");
        await this.safeEditMessage(chatId, messageId, text, {
          reply_markup: buildModelsKeyboard(runtime.model),
        });
        return;
      }
      if (data.startsWith("mode:")) {
        const mode = data.slice("mode:".length);
        await this.setModeForUser(userId, mode);
        const runtime = this.getRuntime(userId);
        await this.api.answerCallbackQuery(query.id, "Da doi mode");
        await this.safeEditMessage(chatId, messageId, [
          `Mode hien tai: ${runtime.mode}`,
          "",
          ...MODE_OPTIONS.map((option) => `- ${option.label}: ${option.description}`),
        ].join("\n"), {
          reply_markup: buildModesKeyboard(runtime.mode),
        });
        return;
      }
      if (data.startsWith("permission:")) {
        const accessMode = data.slice("permission:".length);
        await this.setAccessModeForUser(userId, accessMode);
        const runtime = this.getRuntime(userId);
        await this.api.answerCallbackQuery(query.id, "Da doi permission");
        await this.safeEditMessage(chatId, messageId, [
          `Permission hien tai: ${runtime.accessMode}`,
          "",
          ...ACCESS_MODE_OPTIONS.map((option) => `- ${option.id}: ${option.description}`),
        ].join("\n"), {
          reply_markup: buildPermissionsKeyboard(runtime.accessMode),
        });
        return;
      }
      if (data.startsWith("workspaceidx:")) {
        const runtime = this.getRuntime(userId);
        const choices = runtime.makeWorkspaceChoices();
        const index = Number(data.slice("workspaceidx:".length));
        if (!Number.isInteger(index) || index < 0 || index >= choices.length) {
          await this.api.answerCallbackQuery(query.id, "Workspace khong hop le.");
          return;
        }
        await this.api.answerCallbackQuery(query.id, "Dang doi workspace");
        await this.applyWorkspace(chatId, userId, choices[index], messageId);
        return;
      }
      if (data.startsWith("account:")) {
        const accountId = data.slice("account:".length);
        await this.api.answerCallbackQuery(query.id, "Dang doi account");
        const text = await this.switchAccountForUser(userId, accountId);
        await this.safeEditMessage(chatId, messageId, text);
        return;
      }
      if (data.startsWith("approval:")) {
        const [, key, action] = data.split(":");
        const runtime = this.getRuntime(userId);
        const decision = action === "accept" ? "accept" : "decline";
        runtime.respondToApproval(key, decision);
        await this.api.answerCallbackQuery(query.id, decision === "accept" ? "Da phe duyet" : "Da tu choi");
        await this.safeEditMessage(chatId, messageId, decision === "accept" ? "Da phe duyet yeu cau." : "Da tu choi yeu cau.");
        return;
      }

      await this.api.answerCallbackQuery(query.id, "Khong ho tro thao tac nay.");
    } catch (error) {
      appendLog(`callback_error user=${userId} error=${formatRuntimeError(error)} data=${data}`);
      await this.api.answerCallbackQuery(query.id, truncate(formatRuntimeError(error), 120));
    }
  }

  async ensureApproved(chatId, userId, reply = true) {
    if (isApprovedUser(userId)) {
      return true;
    }
    if (reply) {
      await this.api.sendMessage(chatId, "Tai khoan nay chua duoc pair. Gui /pair de lay ma xac thuc.");
    }
    return false;
  }

  async replyMainMenu(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    await this.api.sendMessage(chatId, this.replyMainMenuText(userId), {
      reply_markup: buildReplyKeyboard(),
    });
  }

  async replyHelp(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, false)) {
      await this.api.sendMessage(chatId, [
        "Bot nay yeu cau pair truoc khi su dung.",
        "",
        "Lenh co san truoc khi pair:",
        "/pair - lay ma pair",
        "/help - xem huong dan",
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }

    await this.api.sendMessage(chatId, formatHelpText(), {
      reply_markup: buildReplyKeyboard(),
    });
  }

  async replyStatus(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    await this.api.sendMessage(chatId, await this.buildStatusTextForUser(userId), {
      reply_markup: buildReplyKeyboard(),
    });
  }

  async replyModels(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const status = this.getStatusSnapshotForUser(userId);
    if (this.isPaused()) {
      await this.api.sendMessage(chatId, [
        "Bot dang tam dung. Gui /start de bat lai neu muon doi model.",
        `Model hien tai: ${status.model}`,
        "",
        ...MODEL_OPTIONS.map((option) => `- ${option.id}`),
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }
    await this.api.sendMessage(chatId, `Model hien tai: ${status.model}`, {
      reply_markup: buildModelsKeyboard(status.model),
    });
  }

  async replyModes(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const status = this.getStatusSnapshotForUser(userId);
    const text = [
      `Mode hien tai: ${status.mode}`,
      "",
      ...MODE_OPTIONS.map((option) => `- ${option.label}: ${option.description}`),
    ].join("\n");
    if (this.isPaused()) {
      await this.api.sendMessage(chatId, [
        "Bot dang tam dung. Gui /start de bat lai neu muon doi mode.",
        "",
        text,
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }
    await this.api.sendMessage(chatId, [
      text,
    ].join("\n"), {
      reply_markup: buildModesKeyboard(status.mode),
    });
  }

  async replyPermissions(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const status = this.getStatusSnapshotForUser(userId);
    const text = [
      `Permission hien tai: ${status.accessMode || "default"}`,
      "",
      ...ACCESS_MODE_OPTIONS.map((option) => `- ${option.id}: ${option.description}`),
    ].join("\n");
    if (this.isPaused()) {
      await this.api.sendMessage(chatId, [
        "Bot dang tam dung. Gui /start de bat lai neu muon doi permission.",
        "",
        text,
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }
    await this.api.sendMessage(chatId, [
      text,
    ].join("\n"), {
      reply_markup: buildPermissionsKeyboard(status.accessMode || "default"),
    });
  }

  async replyWorkspaces(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const status = this.getStatusSnapshotForUser(userId);
    const choices = this.makeWorkspaceChoicesForUser(userId);
    if (this.isPaused()) {
      await this.api.sendMessage(chatId, [
        "Bot dang tam dung. Gui /start de bat lai truoc khi doi workspace.",
        "",
        formatWorkspaceText(status.cwd, choices),
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }
    await this.api.sendMessage(chatId, formatWorkspaceText(status.cwd, choices), {
      reply_markup: buildWorkspaceKeyboard(choices, status.cwd),
    });
  }

  async replyAccounts(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const { accounts, activeAccountId } = this.listAccountsForUser();
    if (this.isPaused()) {
      await this.api.sendMessage(chatId, [
        "Bot dang tam dung. Gui /start de bat lai truoc khi doi account.",
        "",
        formatAccountsText(accounts, activeAccountId),
      ].join("\n"), {
        reply_markup: buildReplyKeyboard(),
      });
      return;
    }
    await this.api.sendMessage(chatId, formatAccountsText(accounts, activeAccountId), {
      reply_markup: buildAccountsKeyboard(accounts, activeAccountId),
    });
  }

  async applyWorkspace(chatId, userId, workspacePath, editMessageId = null) {
    const text = await this.setWorkspaceForUser(userId, workspacePath);

    if (editMessageId) {
      await this.safeEditMessage(chatId, editMessageId, text);
    } else {
      await this.api.sendMessage(chatId, text, {
        reply_markup: buildReplyKeyboard(),
      });
    }
  }

  async replyNewSession(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    const text = await this.newSessionForUser(userId);
    await this.api.sendMessage(chatId, text, {
      reply_markup: buildReplyKeyboard(),
    });
  }

  async replyRestart(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    await this.api.sendMessage(chatId, await this.restartRuntimeForUser(userId), {
      reply_markup: buildReplyKeyboard(),
    });
  }

  async handleStop(chatId, userId) {
    if (!await this.ensureApproved(chatId, userId, true)) {
      return;
    }
    await this.api.sendMessage(chatId, await this.stopForUser(userId));
  }

  async runTurnForUser(userId, prompt, { chatId = null, origin = "telegram" } = {}) {
    this.rememberActiveUser(userId);
    if (this.isPaused()) {
      const pausedText = this.buildPausedTextForUser(userId);
      if (chatId) {
        await this.api.sendMessage(chatId, pausedText, {
          reply_markup: buildReplyKeyboard(),
        });
      }
      throw new Error(pausedText);
    }
    const runtime = this.getRuntime(userId);
    if (runtime.activeTurnId) {
      if (chatId) {
        await this.api.sendMessage(chatId, "Dang co turn dang chay. Gui /stop neu muon ngat.");
      }
      throw new Error("Dang co turn dang chay. Gui /stop neu muon ngat.");
    }

    this.consoleServer.broadcastEvent(
      userId,
      "userPrompt",
      `[${origin === "telegram" ? "Telegram" : "Local"}] ${prompt}`
    );

    const placeholder = chatId ? await this.api.sendMessage(chatId, "Dang gui toi Codex...") : null;
    let turnId = null;
    let latestText = "";
    let renderedText = "";
    const onDelta = (event) => {
      if (turnId && event.turnId !== turnId) {
        return;
      }
      latestText = event.text || latestText;
    };
    const onCompleted = (event) => {
      if (turnId && event.turnId !== turnId) {
        return;
      }
      latestText = event.text || latestText;
    };
    const onFailed = (event) => {
      if (turnId && event.turnId !== turnId) {
        return;
      }
      latestText = `Loi: ${event.error}`;
    };

    runtime.on("assistantDelta", onDelta);
    runtime.on("assistantMessageCompleted", onCompleted);
    runtime.on("turnFailed", onFailed);

    const typingTimer = setInterval(() => {
      if (chatId) {
        this.api.sendChatAction(chatId, "typing").catch(() => {});
      }
    }, TYPING_REFRESH_MS);
    const editTimer = setInterval(() => {
      if (!placeholder) {
        return;
      }
      const nextText = latestText ? truncateForTelegram(latestText, TELEGRAM_MAX_MESSAGE) : "Dang suy nghi...";
      if (nextText === renderedText) {
        return;
      }
      renderedText = nextText;
      this.safeEditMessage(chatId, placeholder.message_id, nextText).catch(() => {});
    }, EDIT_REFRESH_MS);

    try {
      if (chatId) {
        await this.api.sendChatAction(chatId, "typing");
      }
      turnId = await runtime.sendUserText(prompt);
      await runtime.waitForTurn(turnId);

      const thread = await runtime.readThread();
      const finalText = runtime.extractLatestAssistantText(thread) || latestText || "(Khong co noi dung)";
      const parts = splitTelegramMessage(finalText);

      clearInterval(editTimer);
      clearInterval(typingTimer);
      runtime.off("assistantDelta", onDelta);
      runtime.off("assistantMessageCompleted", onCompleted);
      runtime.off("turnFailed", onFailed);

      if (placeholder) {
        await this.safeEditMessage(chatId, placeholder.message_id, parts[0]);
        for (let index = 1; index < parts.length; index += 1) {
          await this.api.sendMessage(chatId, parts[index]);
        }
      }
      return finalText;
    } catch (error) {
      clearInterval(editTimer);
      clearInterval(typingTimer);
      runtime.off("assistantDelta", onDelta);
      runtime.off("assistantMessageCompleted", onCompleted);
      runtime.off("turnFailed", onFailed);

      const message = `Loi: ${formatRuntimeError(error)}`;
      this.consoleServer.broadcastEvent(userId, "turnError", message);
      if (placeholder) {
        await this.safeEditMessage(chatId, placeholder.message_id, truncateForTelegram(message, TELEGRAM_MAX_MESSAGE));
      }
      throw error;
    }
  }

  async sendApprovalPrompt(userId, approval) {
    const chatId = getChatBinding(userId);
    if (!chatId) {
      appendLog(`approval_no_chat user=${userId} key=${approval.key}`);
      return;
    }

    const lines = [
      "Codex dang can phe duyet.",
      `Loai: ${approval.method}`,
    ];
    if (approval.command) {
      lines.push(`Command: ${approval.command}`);
    }
    if (approval.reason) {
      lines.push(`Ly do: ${approval.reason}`);
    }
    if (approval.threadId) {
      lines.push(`Thread: ${approval.threadId}`);
    }

    await this.api.sendMessage(chatId, lines.join("\n"), {
      reply_markup: buildInlineKeyboard([
        [
          { text: "Approve", callback_data: `approval:${approval.key}:accept` },
          { text: "Deny", callback_data: `approval:${approval.key}:deny` },
        ],
      ]),
    });
  }

  async sendUnsupportedPlanPrompt(userId) {
    const chatId = getChatBinding(userId);
    if (!chatId) {
      return;
    }
    await this.api.sendMessage(chatId, [
      "Runtime vua yeu cau structured input trong plan mode.",
      "Bridge Telegram chua tra loi duoc flow nay.",
      "Hay tiep tuc tren desktop neu Codex dang hoi cau lam ro.",
    ].join("\n"));
  }

  async safeEditMessage(chatId, messageId, text, extra = {}) {
    try {
      await this.api.editMessageText(chatId, messageId, text, extra);
    } catch (error) {
      if (!isMessageNotModifiedError(error)) {
        throw error;
      }
    }
  }
}

async function runApproveCommand(pairCode) {
  if (!coerceTrimmedString(pairCode)) {
    throw new Error("Missing pairing code. Usage: approve-pair.cmd PAIR_CODE or node .\\src\\index.js approve PAIR_CODE");
  }
  const result = approvePairingCode(pairCode);
  if (!result.ok) {
    throw new Error(result.error);
  }

  const chatId = getChatBinding(result.userId);
  const token = coerceTrimmedString(process.env.TELEGRAM_BOT_TOKEN);
  if (token && chatId) {
    const api = new TelegramApi(token);
    try {
      await api.sendMessage(chatId, "Pair thanh cong. Gui /menu de bat dau.", {
        reply_markup: buildReplyKeyboard(),
      });
    } catch (error) {
      appendLog(`approve_notify_error user=${result.userId} error=${formatRuntimeError(error)}`);
    }
  }

  process.stdout.write(`Approved Telegram user ${result.userId}\n`);
}

async function runBotCommand() {
  const token = coerceTrimmedString(process.env.TELEGRAM_BOT_TOKEN);
  if (!token) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN environment variable.");
  }

  const bridge = new TelegramCodexBridge({ token });
  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await bridge.start();
}

async function main() {
  const subcommand = (process.argv[2] || "run").trim().toLowerCase();

  if (subcommand === "approve") {
    const pairCode = process.argv[3];
    await runApproveCommand(pairCode);
    return;
  }

  if (subcommand === "run") {
    await runBotCommand();
    return;
  }

  throw new Error(`Unknown subcommand: ${subcommand}`);
}

main().catch((error) => {
  process.stderr.write(`${formatRuntimeError(error)}\n`);
  process.exitCode = 1;
});
