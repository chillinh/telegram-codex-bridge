#!/usr/bin/env node

const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { app, safeStorage } = require("electron");

function resolvePaths() {
  const roamingAppDataDir = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const appDataDir = path.dirname(
    process.env.CODEX_MANAGER_STATE_PATH || path.join(roamingAppDataDir, "CodexManager", "state.json")
  );
  const liveCodexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

  return {
    roamingAppDataDir,
    appDataDir,
    electronUserDataDir: process.env.CODEX_MANAGER_ELECTRON_USER_DATA_DIR || path.join(roamingAppDataDir, "codex-manager"),
    stateFilePath: process.env.CODEX_MANAGER_STATE_PATH || path.join(appDataDir, "state.json"),
    liveAuthFilePath: path.join(liveCodexHome, "auth.json"),
  };
}

async function readState(stateFilePath) {
  const raw = await fs.readFile(stateFilePath, "utf8");
  const parsed = JSON.parse(raw);
  return {
    schemaVersion: parsed.schemaVersion || 1,
    activeAccountId: parsed.activeAccountId || null,
    accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
    logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {},
  };
}

async function writeState(stateFilePath, state) {
  await fs.mkdir(path.dirname(stateFilePath), { recursive: true });
  const tempPath = `${stateFilePath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(tempPath, stateFilePath);
}

function toAccountView(account, activeAccountId) {
  return {
    id: account.id,
    label: account.label,
    accountEmail: account.accountEmail || null,
    accountId: account.accountId || null,
    authSource: account.authSource,
    quota: account.quota || null,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    lastUsedAt: account.lastUsedAt || null,
    lastWarmupAt: account.lastWarmupAt || null,
    notes: account.notes || null,
    tags: Array.isArray(account.tags) ? account.tags : [],
    isActive: activeAccountId === account.id,
  };
}

function decryptAuthPayload(encryptedAuthPayload) {
  if (typeof encryptedAuthPayload !== "string" || !encryptedAuthPayload.trim()) {
    throw new Error("Account payload is missing.");
  }

  if (encryptedAuthPayload.startsWith("safe:")) {
    const payload = Buffer.from(encryptedAuthPayload.slice(5), "base64");
    return safeStorage.decryptString(payload);
  }

  if (encryptedAuthPayload.startsWith("plain:")) {
    return Buffer.from(encryptedAuthPayload.slice(6), "base64").toString("utf8");
  }

  throw new Error("Unsupported account payload format.");
}

async function listAccounts() {
  const { stateFilePath } = resolvePaths();
  const state = await readState(stateFilePath);
  return {
    activeAccountId: state.activeAccountId,
    accounts: state.accounts.map((account) => toAccountView(account, state.activeAccountId)),
  };
}

async function switchAccount(accountId) {
  if (!accountId) {
    throw new Error("Account id is required.");
  }

  const { stateFilePath, liveAuthFilePath } = resolvePaths();
  const state = await readState(stateFilePath);
  const account = state.accounts.find((entry) => entry.id === accountId);
  if (!account) {
    throw new Error("Account not found.");
  }

  const authPayload = JSON.parse(decryptAuthPayload(account.encryptedAuthPayload));
  const now = new Date().toISOString();

  await fs.mkdir(path.dirname(liveAuthFilePath), { recursive: true });
  await fs.writeFile(liveAuthFilePath, JSON.stringify(authPayload, null, 2), "utf8");

  state.activeAccountId = accountId;
  account.lastUsedAt = now;
  account.updatedAt = now;

  await writeState(stateFilePath, state);

  return {
    activeAccountId: accountId,
    account: toAccountView(account, accountId),
    liveAuthFilePath,
  };
}

async function emitResult(payload) {
  const outputFilePath = process.env.CODEX_MANAGER_HELPER_OUTPUT;
  if (outputFilePath) {
    await fs.mkdir(path.dirname(outputFilePath), { recursive: true });
    await fs.writeFile(outputFilePath, JSON.stringify(payload, null, 2), "utf8");
    return;
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  const paths = resolvePaths();
  app.setName("codex-manager");
  app.setPath("appData", paths.roamingAppDataDir);
  app.setPath("userData", paths.electronUserDataDir);
  await app.whenReady();

  const [, , action, ...rest] = process.argv;
  if (!action) {
    throw new Error("Missing action. Use list or switch <accountId>.");
  }

  if (action === "list") {
    await emitResult({ ok: true, result: await listAccounts() });
    return;
  }

  if (action === "switch") {
    await emitResult({ ok: true, result: await switchAccount(rest[0]) });
    return;
  }

  throw new Error(`Unsupported action: ${action}`);
}

main()
  .then(() => {
    app.exit(0);
  })
  .catch((error) => {
    emitResult({
      ok: false,
      error: error instanceof Error ? error.message : String(error || "Unknown error"),
    }).finally(() => {
      app.exit(1);
    });
  });
