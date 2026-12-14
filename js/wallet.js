import "../css/ecs.css";
import { ownerKey, bytesToBase64Url, base64UrlToBytes, randomBytes, encryptConnectionBackup, decryptConnectionBackup, rememberGrant } from "./backup.mjs";
import { BrowserQRCodeReader } from "@zxing/browser";
import {
    buildNwcUri,
    generateNwcClientIdentity,
    loadSubscriptionOffer,
    NostrPaymentMessages,
    NwcKit,
    parseNwcUri
} from "nwckit";
import { InvoiceQr } from "./invoice-qr.js";
import { socialPanel } from "./social.js";

import { locked, wallets, currentWallet, chooseWallet, availableName, renameWallet, removeWallet, migrateWallet, collectWallets, mergeWallets } from "./wallets.mjs";

let sessionId;
let addingWallet = false;
let connecting = false;
function selectedWallet() {
    return wallets().find(entry => entry.id === sessionId);
}
function savedString() {
    return selectedWallet()?.nwcString || "";
}
const cameraPermissionPromptKey = "nwc_wallet_camera_permission_prompted_v3";
const themeKey = "nwc_wallet_theme";
const swapHistoryKey = "nwc_wallet_swap_history";
const contactsKey = "nwc_wallet_contacts";
const subscriptionsKey = "nwc_wallet_subscriptions";
const installPromptDismissedKey = "nwc_wallet_install_prompt_dismissed";
const installPromptSnoozedUntilKey = "nwc_wallet_install_prompt_snoozed_until";
const deviceUnlockEnabledKey = "nwc_wallet_device_unlock_enabled";
const deviceUnlockCredentialKey = "nwc_wallet_device_unlock_credential";
const deviceUnlockPromptedKey = "nwc_wallet_device_unlock_prompted";
const deviceUnlockRepairKey = "nwc_wallet_device_unlock_repair_v2";
const billingApiBaseUrl = "https://ocb.easycryptosend.it/api/billing";
const providerInfoUrl = "https://nwc.easycryptosend.it/api/nwc/provider-info";
const appBuild = "pwa-v21";
const easyCryptoSendHost = "easycryptosend.it";
const bitcoinOnchainAsset = {
    asset: "BTC",
    chain: "bitcoin",
    network: "mainnet",
    rail: "onchain"
};
const bitcoinLightningAsset = {
    asset: "BTC",
    chain: "bitcoin",
    network: "mainnet",
    rail: "lightning"
};
const usdtTaprootAsset = {
    asset: "USDT",
    chain: "bitcoin",
    network: "mainnet",
    rail: "taproot-assets"
};
const usdtLightningAsset = {
    asset: "USDT",
    chain: "bitcoin",
    network: "mainnet",
    rail: "taproot-assets-lightning"
};
const swapAssetChoices = {
    btc_onchain: {
        label: "BTC",
        name: "Bitcoin",
        icon: "₿",
        destinationLabel: "Bitcoin address",
        destinationPlaceholder: "bc1...",
        loadedLabel: "Bitcoin address loaded",
        amountUnit: "sat",
        minAmount: 25000,
        defaultAmount: "25000",
        asset: bitcoinOnchainAsset
    },
    btc_lightning: {
        label: "LNBTC",
        name: "Lightning BTC",
        icon: "⚡︎",
        destinationLabel: "Lightning invoice",
        destinationPlaceholder: "lnbc...",
        loadedLabel: "Lightning invoice loaded",
        amountUnit: "sat",
        minAmount: 25000,
        defaultAmount: "25000",
        asset: bitcoinLightningAsset
    },
    usdt_taproot: {
        label: "USDT",
        name: "Taproot Assets",
        icon: "$",
        destinationLabel: "USDT Taproot address",
        destinationPlaceholder: "taprt...",
        loadedLabel: "USDT Taproot address loaded",
        amountUnit: "usdt",
        minAmount: 0.01,
        defaultAmount: "1",
        asset: usdtTaprootAsset
    },
    usdt_lightning: {
        label: "LNUSDT",
        name: "USDT Lightning",
        icon: "₮",
        destinationLabel: "USDT Lightning invoice",
        destinationPlaceholder: "ln...",
        loadedLabel: "USDT Lightning invoice loaded",
        amountUnit: "usdt",
        minAmount: 0.01,
        defaultAmount: "1",
        asset: usdtLightningAsset
    }
};

let client = null;
let appMessages = null;
let connection = null;
let walletCapabilities = null;
let walletInfo = null;
let lastCreatedInvoice = "";
let lastSwapDepositAddress = "";
let pendingSwapAttempt = null;

function withSwapRequestId(request) {
    const fingerprint = JSON.stringify(request);
    if (!pendingSwapAttempt || pendingSwapAttempt.fingerprint !== fingerprint) {
        pendingSwapAttempt = {
            fingerprint,
            requestId: crypto.randomUUID().replaceAll("-", "")
        };
    }
    return { ...request, requestId: pendingSwapAttempt.requestId };
}
let currentView = "home";
let qrReader = null;
let scannerControls = null;
let scannerStream = null;
let activeScanTarget = null;
let activeScanStatus = null;
let deferredInstallPrompt = null;
let swapHistory = [];
let transactions = [];
let activityFilter = "all";
let nextOffset = 0;
let hasMore = false;
let activityRevision = 0;
let activityBusy = false;
let contacts = [];
let subscriptions = [];
let deviceUnlockRequestInFlight = false;
let deviceUnlockOverlayMode = "unlock";
let swapSendAssetKey = "btc_onchain";
let swapReceiveAssetKey = "btc_lightning";
let activeBalanceAsset = "LNBTC";
let walletAssetBalances = [];
let receiveAsset = "LNBTC";
let payAsset = "LNBTC";
let schedulerAsset = "LNBTC";
let selectedSubscription = null;
let activeAssetPickerSide = "send";
let backupPasswordResolver = null;
let pendingBackupFile = null;

function $(id) {
    return document.getElementById(id);
}

function text(id, value) {
    const el = $(id);
    if (el) el.textContent = value ?? "";
}

function value(id, nextValue) {
    const el = $(id);
    if (el) el.value = nextValue ?? "";
}

function status(id, message, type = "info") {
    const el = $(id);
    if (!el) return;

    el.textContent = message || "";
    el.dataset.type = type;
}

function scannerStatus(message, type = "info") {
    status("qrScannerStatus", `${message}\n${appBuild}`, type);
}

function getCameraErrorMessage(err) {
    const name = err?.name || "CameraError";

    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        return "Camera permission denied. Enable camera access from the address bar lock icon and try again.";
    }

    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        return "No camera found by the browser. If you are using a simulator or a desktop without a camera, use Paste.";
    }

    if (name === "NotReadableError" || name === "TrackStartError") {
        return "Camera is busy or unreadable. Close other apps using the camera and try again.";
    }

    if (name === "OverconstrainedError" || name === "ConstraintNotSatisfiedError") {
        return "Camera found, but it does not match the requested settings. Trying basic settings.";
    }

    if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
        return "Camera access requires HTTPS or localhost.";
    }

    return `Camera unavailable (${name}). Use Paste or check browser permissions.`;
}

function clearStatus(id) {
    const el = $(id);
    if (!el) return;

    el.textContent = "";
    delete el.dataset.type;
}

function getResponseData(payload) {
    if (!payload || typeof payload !== "object") return null;
    return payload.data ?? payload;
}

function getErrorMessage(payload, fallback) {
    const error = payload?.error || payload?.message || "";
    const detail = payload?.detail || "";

    if (error && detail) {
        return `${error}: ${detail}`;
    }

    return error || detail || payload?.raw || fallback;
}

async function readApiResponse(response) {
    const raw = await response.text();
    let payload = null;

    try {
        payload = raw ? JSON.parse(raw) : null;
    } catch {
        payload = { raw };
    }

    if (!response.ok) {
        throw new Error(getErrorMessage(payload, `HTTP ${response.status}`));
    }

    return getResponseData(payload);
}

function isNostrPubkey(value) {
    return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function isEasyCryptoSendConnection(parsedConnection) {
    try {
        return new URL(parsedConnection?.relayUrl || "").hostname.toLowerCase() === "relay.easycryptosend.it";
    } catch {
        return false;
    }
}

async function getProviderRotation(parsedConnection) {
    if (!isEasyCryptoSendConnection(parsedConnection) || !isNostrPubkey(parsedConnection?.walletPubkey)) {
        return null;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);

    try {
        const response = await fetch(providerInfoUrl, {
            method: "GET",
            cache: "no-store",
            signal: controller.signal
        });
        const provider = await readApiResponse(response);
        const currentPubkey = String(provider?.walletServicePubkey || "").toLowerCase();
        const savedPubkey = parsedConnection.walletPubkey.toLowerCase();
        const retiredPubkeys = Array.isArray(provider?.retiredWalletServicePubkeys)
            ? provider.retiredWalletServicePubkeys.map(value => String(value).toLowerCase())
            : [];

        if (!isNostrPubkey(currentPubkey) || currentPubkey === savedPubkey || !retiredPubkeys.includes(savedPubkey)) {
            return null;
        }

        return {currentPubkey, savedPubkey};
    } catch (err) {
        console.warn("Could not verify NWC provider key rotation.", err);
        return null;
    } finally {
        window.clearTimeout(timeout);
    }
}

function shorten(input, start = 10, end = 8) {
    if (!input) return "-";
    return input.length <= start + end + 3 ? input : `${input.slice(0, start)}...${input.slice(-end)}`;
}

function extractEmail(input) {
    const match = String(input || "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return match?.[0] || "";
}

function formatSats(amount) {
    const value = Number(amount || 0);
    return `${Number.isFinite(value) ? value.toLocaleString("en-US") : "0"} sats`;
}

function formatTime(unixSeconds) {
    if (!unixSeconds) return "-";
    return new Date(unixSeconds * 1000).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function todayIsoDate() {
    return toIsoDate(new Date());
}

function toIsoDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function createHistoryItem({ title, meta, amount, amountType, statusText }) {
    const item = document.createElement("div");
    item.className = "history-item";

    const left = document.createElement("div");
    const titleEl = document.createElement("div");
    titleEl.className = "history-title";
    titleEl.textContent = title;
    const metaEl = document.createElement("div");
    metaEl.className = "history-meta";
    metaEl.textContent = meta || "-";
    left.append(titleEl, metaEl);

    const right = document.createElement("div");
    const amountEl = document.createElement("div");
    amountEl.className = `history-amount ${amountType || ""}`.trim();
    amountEl.textContent = amount;
    const statusEl = document.createElement("div");
    statusEl.className = "history-status";
    statusEl.textContent = statusText || "";
    right.append(amountEl, statusEl);

    item.append(left, right);
    return item;
}

function setEmptyList(id, message) {
    const list = $(id);
    if (!list) return;

    list.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = message;
    list.appendChild(empty);
}

function currentNwcString() {
    return savedString();
}

function satsAmount(amountSats) {
    return {
        value: String(Math.round(amountSats)),
        unit: "sat"
    };
}

function hasEasyCryptoSendSwapAccess() {
    return currentNwcString().toLowerCase().includes(easyCryptoSendHost);
}

function swapStorage(connection) {
    return swapHistoryKey + ":" + connection.walletPubkey + ":" + ownerKey(connection);
}

function loadSwapHistory() {
    // Bind legacy, unscoped swaps only to the previously saved connection.
    const saved = savedString();
    if (saved && localStorage.getItem(swapHistoryKey)) {
        let previous;
        try { previous = swapStorage(parseNwcUri(saved)); }
        catch { swapHistory = readJsonArray(swapStorage(connection)); return; }
        if (!localStorage.getItem(previous)) {
            localStorage.setItem(previous, localStorage.getItem(swapHistoryKey));
            localStorage.removeItem(swapHistoryKey);
        }
    }
    swapHistory = readJsonArray(swapStorage(connection)).slice(0, 20);
}

function saveSwapHistory() {
    if (connection) localStorage.setItem(swapStorage(connection), JSON.stringify(swapHistory.slice(0, 20)));
}

function loadSchedulerState() {
    contacts = readJsonArray(contactsKey + ":" + sessionId);
    subscriptions = readJsonArray(subscriptionsKey);
}

function readJsonArray(key) {
    try {
        const parsed = JSON.parse(localStorage.getItem(key) || "[]");
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveContacts() {
    localStorage.setItem(contactsKey + ":" + sessionId, JSON.stringify(contacts.slice(0, 100)));
}

function saveSubscriptions() {
    localStorage.setItem(subscriptionsKey, JSON.stringify(subscriptions));
}

function upsertContact(contact) {
    if (!contact?.pubkey) return;

    contacts = [
        {
            ...contact,
            updatedAt: Date.now()
        },
        ...contacts.filter(item => item.pubkey !== contact.pubkey)
    ].slice(0, 100);

    saveContacts();
}

function upsertSubscription(subscription) {
    if (!subscription?.subscriptionId) return;

    subscriptions = [
        {
            ...subscription,
            updatedAt: Date.now()
        },
        ...subscriptions.filter(item => item.subscriptionId !== subscription.subscriptionId ||
            item.ownerPubkey !== subscription.ownerPubkey || item.walletPubkey !== subscription.walletPubkey)
    ];

    saveSubscriptions();
    renderScheduler();
}

function addSwapHistory(entry) {
    if (!entry?.swapId) return;

    swapHistory = [
        {
            ...entry,
            createdAt: entry.createdAt || Date.now()
        },
        ...swapHistory.filter(item => item.swapId !== entry.swapId)
    ].slice(0, 20);

    saveSwapHistory();
    renderActivity();
}

function getInitialTheme() {
    const saved = localStorage.getItem(themeKey);
    if (saved === "light" || saved === "dark") {
        return saved;
    }

    return "dark"; // window.matchMedia?.("(prefers-color-scheme: light)")?.matches ? "light" : "dark";
}

function applyTheme(theme) {
    const nextTheme = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = nextTheme;
    localStorage.setItem(themeKey, nextTheme);

    const isLight = nextTheme === "light";
    $("themeToggleButton")?.setAttribute("aria-checked", String(isLight));
    text("themeToggleLabel", isLight ? "Light" : "Dark");
}

function toggleTheme() {
    const currentTheme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    applyTheme(currentTheme === "light" ? "dark" : "light");
}

function requestBackupPassword(mode) {
    if (backupPasswordResolver) {
        return Promise.reject(new Error("A backup prompt is already open."));
    }

    const isExport = mode === "export";
    text("backupPasswordTitle", isExport ? "Encrypt backup" : "Unlock backup");
    text(
        "backupPasswordText",
        isExport
            ? "Choose a password for this backup file. It cannot be recovered if you forget it."
            : "Enter the password used when this backup was created."
    );
    value("backupPasswordInput", "");
    value("backupPasswordConfirmInput", "");
    $("backupPasswordConfirmWrap").hidden = !isExport;
    clearStatus("backupPasswordStatus");
    $("backupPasswordOverlay").hidden = false;

    setTimeout(() => $("backupPasswordInput")?.focus(), 0);

    return new Promise(resolve => {
        backupPasswordResolver = { resolve, mode };
    });
}

function closeBackupPassword(password = null) {
    const pending = backupPasswordResolver;
    backupPasswordResolver = null;
    $("backupPasswordOverlay").hidden = true;
    value("backupPasswordInput", "");
    value("backupPasswordConfirmInput", "");
    pending?.resolve(password);
}

function submitBackupPassword() {
    if (!backupPasswordResolver) return;

    const password = $("backupPasswordInput").value;
    if (password.length < 10) {
        status("backupPasswordStatus", "Use at least 10 characters.", "error");
        return;
    }

    if (backupPasswordResolver.mode === "export" && password !== $("backupPasswordConfirmInput").value) {
        status("backupPasswordStatus", "Passwords do not match.", "error");
        return;
    }

    closeBackupPassword(password);
}

async function exportEncryptedBackup() {
    if (!wallets().length) {
        status("settingsStatus", "Connect a wallet before creating a backup.", "error");
        return;
    }

    try {
        const password = await requestBackupPassword("export");
        if (!password) return;

        const payload = await locked(collectWallets);
        const backup = await encryptConnectionBackup(payload, password);
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `nwcwallet-backup-${new Date().toISOString().slice(0, 10)}.json`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 0);
        status("settingsStatus", `Backup created for ${payload.wallets.length} wallet(s). Keep the password separate.`, "success");
    } catch (err) {
        console.error(err);
        status("settingsStatus", err?.message || String(err), "error");
    }
}

async function importEncryptedBackup(file) {
    if (!file) return;

    try {
        const password = await requestBackupPassword("import");
        if (!password) return;

        const backup = JSON.parse(await file.text());
        const payload = await decryptConnectionBackup(backup, password);
        if (!payload.wallets) {
            const name = prompt("Name for the imported wallet", "Imported wallet");
            if (name === null) return;
            payload.name = name;
        }
        const result = await locked(() => mergeWallets(payload, {confirmPlan: plan => {
            const conflicts = plan.preserved.length ? "\nKeep this device's existing Social keys for: " + plan.preserved.join(", ") + ". The conflicting keys from the file will be skipped." : "";
            return confirm("Add " + plan.added.length + " wallet(s) and merge local credentials? " +
                plan.duplicates + " already saved. No wallets will be replaced. No payments will be scheduled." + conflicts);
        }}));
        if (!result) return;
        if (result.first) {
            sessionId = currentWallet().id;
            applyTheme(getInitialTheme());
            maskBalance(localStorage.getItem("balanceHidden") === "1");
        }
        selectedSubscription = null;
        loadSchedulerState();
        renderScheduler();
        if (connection) {
            loadSwapHistory();
            renderActivity();
        }
        setView("wallet");
        status("walletNotice", "Imported " + result.added.length + " wallet(s). Already saved: " + result.duplicates +
            (result.preserved.length ? ". Kept local Social keys for " + result.preserved.join(", ") : "") +
            ". Select a wallet to connect.", "success");
    } catch (err) {
        console.error(err);
        status("settingsStatus", err?.message || String(err), "error");
    } finally {
        $("backupFileInput").value = "";
        pendingBackupFile = null;
    }
}

function isDeviceUnlockAvailable() {
    return window.isSecureContext && !!navigator.credentials && !!window.PublicKeyCredential;
}

function isDeviceUnlockEnabled() {
    return localStorage.getItem(deviceUnlockEnabledKey) === "1" && !!localStorage.getItem(deviceUnlockCredentialKey);
}

function repairDeviceUnlockPromptState() {
    const wasPrompted = localStorage.getItem(deviceUnlockPromptedKey) === "1";
    const hasCredential = !!localStorage.getItem(deviceUnlockCredentialKey);
    const alreadyRepaired = localStorage.getItem(deviceUnlockRepairKey) === "1";

    if (wasPrompted && !hasCredential && !alreadyRepaired) {
        localStorage.removeItem(deviceUnlockPromptedKey);
        localStorage.setItem(deviceUnlockRepairKey, "1");
    }
}

function getDeviceUnlockErrorMessage(err) {
    const message = err?.message || "";

    if (/pending/i.test(message)) {
        return "Secure unlock is already open. Complete or cancel the system prompt and try again.";
    }

    if (err?.name === "NotAllowedError") {
        return "Secure unlock was cancelled or timed out.";
    }

    if (err?.name === "NotSupportedError") {
        return "This browser does not support secure unlock on this device.";
    }

    if (err?.name === "SecurityError") {
        return "Secure unlock requires HTTPS or localhost.";
    }

    return message || "Secure unlock failed.";
}

function getDeviceUnlockCredentialId() {
    return localStorage.getItem(deviceUnlockCredentialKey) || "";
}

function getDeviceUnlockLabel() {
    const ua = window.navigator.userAgent || "";
    if (/iphone|ipad|ipod|android/i.test(ua)) return "Face ID, fingerprint or passkey";
    if (/macintosh|mac os x/i.test(ua)) return "Touch ID or passkey";
    if (/windows/i.test(ua)) return "Windows Hello or passkey";
    return "Passkey";
}

function updateDeviceUnlockUi() {
    const available = isDeviceUnlockAvailable();
    const enabled = isDeviceUnlockEnabled();
    const button = $("deviceUnlockToggleButton");

    if (!button) return;

    button.disabled = !available || deviceUnlockRequestInFlight;
    button.setAttribute("aria-checked", String(enabled));
    text("deviceUnlockToggleLabel", deviceUnlockRequestInFlight ? "..." : enabled ? "On" : available ? "Off" : "No");
}

async function createDeviceUnlockCredential() {
    const userId = randomBytes(32);
    const credential = await navigator.credentials.create({
        publicKey: {
            challenge: randomBytes(32),
            rp: {
                name: "NwcWallet"
            },
            user: {
                id: userId,
                name: "nwcwallet-local-user",
                displayName: "NwcWallet"
            },
            pubKeyCredParams: [
                { type: "public-key", alg: -7 },
                { type: "public-key", alg: -257 }
            ],
            authenticatorSelection: {
                residentKey: "preferred",
                userVerification: "required"
            },
            attestation: "none",
            timeout: 60000
        }
    });

    if (!credential?.rawId) {
        throw new Error("Secure unlock was not created.");
    }

    localStorage.setItem(deviceUnlockCredentialKey, bytesToBase64Url(credential.rawId));
    localStorage.setItem(`${deviceUnlockCredentialKey}_user`, bytesToBase64Url(userId));
    localStorage.setItem(deviceUnlockEnabledKey, "1");
    localStorage.setItem(deviceUnlockPromptedKey, "1");
}

async function requestDeviceUnlock(statusId = "settingsStatus") {
    if (deviceUnlockRequestInFlight) {
        throw new Error("Secure unlock is already open. Complete or cancel the system prompt and try again.");
    }

    const credentialId = getDeviceUnlockCredentialId();
    if (!credentialId) {
        throw new Error("Secure unlock is not configured.");
    }

    deviceUnlockRequestInFlight = true;
    updateDeviceUnlockUi();

    try {
        const credential = await navigator.credentials.get({
            publicKey: {
                challenge: randomBytes(32),
                allowCredentials: [{
                    type: "public-key",
                    id: base64UrlToBytes(credentialId)
                }],
                userVerification: "required",
                timeout: 60000
            }
        });

        if (!credential) {
            throw new Error("Secure unlock was cancelled.");
        }

        status(statusId, "Unlocked.", "success");
    } finally {
        deviceUnlockRequestInFlight = false;
        updateDeviceUnlockUi();
    }
}

async function enableDeviceUnlock(statusId = "settingsStatus") {
    if (deviceUnlockRequestInFlight) {
        status(statusId, "Secure unlock is already open. Complete or cancel the system prompt and try again.", "error");
        return false;
    }

    if (!isDeviceUnlockAvailable()) {
        status(statusId, "Secure unlock requires HTTPS, localhost and a browser with passkey support.", "error");
        updateDeviceUnlockUi();
        return false;
    }

    try {
        deviceUnlockRequestInFlight = true;
        updateDeviceUnlockUi();
        status(statusId, `Creating secure unlock with ${getDeviceUnlockLabel()}...`);
        await createDeviceUnlockCredential();
        status(statusId, "Secure unlock enabled.", "success");
        return true;
    } catch (err) {
        console.error(err);
        status(statusId, getDeviceUnlockErrorMessage(err), "error");
        return false;
    } finally {
        deviceUnlockRequestInFlight = false;
        updateDeviceUnlockUi();
    }
}

async function disableDeviceUnlock(statusId = "settingsStatus") {
    const confirmed = window.confirm("Disable secure unlock for this device?");
    if (!confirmed) {
        return false;
    }

    localStorage.removeItem(deviceUnlockEnabledKey);
    localStorage.removeItem(deviceUnlockCredentialKey);
    localStorage.removeItem(`${deviceUnlockCredentialKey}_user`);
    localStorage.setItem(deviceUnlockPromptedKey, "1");
    updateDeviceUnlockUi();
    status(statusId, "Secure unlock disabled.", "success");
    return true;
}

async function toggleDeviceUnlock() {
    if (isDeviceUnlockEnabled()) {
        await disableDeviceUnlock("settingsStatus");
    } else {
        await enableDeviceUnlock("settingsStatus");
    }
}

async function maybeOfferDeviceUnlock() {
    if (!client || isDeviceUnlockEnabled() || localStorage.getItem(deviceUnlockPromptedKey) || !isDeviceUnlockAvailable()) {
        return;
    }

    localStorage.setItem(deviceUnlockPromptedKey, "1");
    showDeviceUnlockSetupOverlay();
}

function showDeviceUnlockOverlay(message = "") {
    const overlay = $("deviceUnlockOverlay");
    if (!overlay) return;

    deviceUnlockOverlayMode = "unlock";
    text("deviceUnlockTitle", "Unlock NwcWallet");
    text("deviceUnlockText", `Use ${getDeviceUnlockLabel()} to open the wallet.`);
    text("deviceUnlockRetryButton", "Unlock");
    $("deviceUnlockForgetButton").hidden = true;
    status("deviceUnlockStatus", message, message ? "error" : "info");
    overlay.hidden = false;
}

function showDeviceUnlockSetupOverlay() {
    const overlay = $("deviceUnlockOverlay");
    if (!overlay) return;

    deviceUnlockOverlayMode = "setup";
    text("deviceUnlockTitle", "Protect NwcWallet");
    text("deviceUnlockText", `Enable ${getDeviceUnlockLabel()} whenever you open this saved wallet.`);
    text("deviceUnlockRetryButton", "Enable secure unlock");
    $("deviceUnlockForgetButton").hidden = false;
    text("deviceUnlockForgetButton", "Not now");
    clearStatus("deviceUnlockStatus");
    overlay.hidden = false;
}

function hideDeviceUnlockOverlay() {
    const overlay = $("deviceUnlockOverlay");
    if (overlay) overlay.hidden = true;
    clearStatus("deviceUnlockStatus");
}

async function unlockSavedConnectionBeforeConnect() {
    if (!isDeviceUnlockEnabled()) {
        return true;
    }

    if (!isDeviceUnlockAvailable()) {
        showDeviceUnlockOverlay("Secure unlock is not available in this browser. Use Settings after reconnecting to disable it.");
        return false;
    }

    showDeviceUnlockOverlay();

    try {
        status("deviceUnlockStatus", "Waiting for secure unlock...");
        await requestDeviceUnlock("deviceUnlockStatus");
        hideDeviceUnlockOverlay();
        return true;
    } catch (err) {
        console.error(err);
        showDeviceUnlockOverlay(getDeviceUnlockErrorMessage(err));
        return false;
    }
}

function isStandaloneMode() {
    return window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true;
}

function isIosDevice() {
    return /iphone|ipad|ipod/i.test(window.navigator.userAgent || "");
}

function shouldShowInstallPrompt() {
    if (isStandaloneMode() || localStorage.getItem(installPromptDismissedKey)) {
        return false;
    }

    const snoozedUntil = Number(localStorage.getItem(installPromptSnoozedUntilKey) || "0");
    return !snoozedUntil || Date.now() > snoozedUntil;
}

function showInstallPrompt(mode) {
    if (!shouldShowInstallPrompt()) {
        return;
    }

    const prompt = $("installPrompt");
    const installButton = $("installAppButton");
    if (mode === "ios") {
        text("installPromptText", "Tap Share, then Add to Home Screen. No store download required.");
        installButton.hidden = true;
    } else if (deferredInstallPrompt) {
        text("installPromptText", "Use it like an app, directly from your browser. No store download required.");
        text("installAppButton", "Add to Home Screen");
        installButton.hidden = false;
    } else {
        text("installPromptText", "Open your browser menu and choose Install app or Add to Home Screen. No store download required.");
        text("installAppButton", "How to add");
        installButton.hidden = false;
    }

    prompt.hidden = false;
}

function hideInstallPrompt() {
    $("installPrompt").hidden = true;
}

async function installPwa() {
    if (!deferredInstallPrompt) {
        const message = "Open your browser menu and choose Install app or Add to Home Screen.";
        text("installPromptText", `${message} No store download required.`);
        window.alert(message);
        return;
    }

    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;

    if (choice?.outcome === "accepted") {
        localStorage.setItem(installPromptDismissedKey, "1");
        localStorage.removeItem(installPromptSnoozedUntilKey);
        hideInstallPrompt();
    }
}

function dismissInstallPrompt() {
    const oneDayMs = 24 * 60 * 60 * 1000;
    localStorage.setItem(installPromptSnoozedUntilKey, String(Date.now() + oneDayMs));
    hideInstallPrompt();
}

function updateSwapAccessGate(view = currentView) {
    const isBlocked = view === "swap" && !hasEasyCryptoSendSwapAccess();

    $("swapAccessModal").hidden = !isBlocked;
    $("createForwardSwapButton").disabled = isBlocked || !client;
    $("createReverseSwapButton").disabled = isBlocked || !client;
}

const appViews = new Set(["connected-apps","app-wallet","app-social","app-scheduler"]);

function appCard(tag, label, verified = false, discover = false) {
    const badge = $(tag + "State");
    badge.textContent = label;
    badge.dataset.live = String(verified);
    const card = $(tag + "Card");
    const target = $(discover ? "discoverApps" : "installedApps");
    if (card.parentElement !== target) target.append(card);
}

function socialState(state) {
    const linked = state === "linked";
    appCard("hypeApp", ({linked:"Connected", pending:"Pairing pending", absent:"Not connected",
        checking:"Checking...", offline:"Status unavailable"})[state] || "Not connected", linked, !linked && state !== "offline" && state !== "checking");
    $("appInbox").hidden = !linked;
    text("hypeAppManage", state === "absent" ? "Connect" : "Manage");
}

const settingsViews = new Set(["settings", "security", "appearance", "advanced", "about", "wallet", "backup", "nwc-string"]);
const paymentViews = new Set(["scheduler", "new-payment", "subscriptions", "installments", "contacts", "payment-details"]);
let approving = false;

function setView(view, navigatingBack = false) {
    if (view === "payment-details" && !selectedSubscription && !walletCapabilities?.canPaySubscriptionInvoice) view = "scheduler";
    if ($("paymentReview").open) $("paymentReview").close("cancel");
    $("connectionDetails").open = false;
    $("paymentTech").open = false;
    hideCredential();
    if ($("walletAction").open) $("walletAction").close();
    if (view === "wallet") clearStatus("walletNotice");
    if (view !== "nwc-string" && currentView === "nwc-string") value("nwcInput", "");
    if (view === "nwc-string" && currentView !== view) {
        $("allowCreate").checked = false;
        value("nwcInput", "");
        value("newWalletName", "");
        clearStatus("nwcStringStatus");
    }
    if (view === "wallet" || view === "nwc-string" || view === "home") renderWallets();
    if (requiresConnection(view) && !client) {
        view = wallets().length ? "wallet" : "nwc-string";
    }

    if (!navigatingBack && view !== currentView && client && currentView !== "nwc-string") {
        history.replaceState({...history.state, walletView: currentView}, "");
        history.pushState({walletView: view, previousView:currentView}, "", location.pathname + location.search);
    }
    currentView = view;
    const activeTarget = appViews.has(view) ? "connected-apps" : settingsViews.has(view) ? "settings" : paymentViews.has(view) ? "scheduler"
        : ["receive", "pay", "swap", "messages"].includes(view) ? "home" : view;
    const page = document.querySelector('.app-view[data-view="' + view + '"]');
    if (settingsViews.has(view) && view !== "nwc-string") {
        clearStatus("settingsStatus");
        page.append($("settingsStatus"));
    }
    if (paymentViews.has(view)) {
        clearStatus("schedulerStatus");
        page.append($("schedulerStatus"));
        if (view === "new-payment" || view === "payment-details") updateSchedulerAuthorizationUi();
    }
    window.scrollTo(0, 0);
    if (view === "home") socialPanel.checkHome(connection);
    else socialPanel.stopHome();
    if (view === "activity" && transactions.length < 25 && hasMore) refreshTransactions();
    $("methodDetails").open = false;
    $("socialTechnical").open = false;
    if (view === "connected-apps" || view === "app-wallet" || view === "app-scheduler") refreshConnectionPermissions(client);
    if (view === "connected-apps" || view === "app-social" || view === "messages") {
        $(view === "messages" ? "messagesSlot" : "socialSlot").append($("socialCard"));
        socialState("checking");
        socialPanel.open(connection, getCustomerPubkey(), view === "messages", socialState);
    } else {
        socialPanel.close();
    }

    document.querySelectorAll(".app-view").forEach(page => {
        page.classList.toggle("active", page.dataset.view === view);
    });

    document.querySelectorAll(".nav-item").forEach(button => {
        button.classList.toggle("active", button.dataset.viewTarget === activeTarget);
    });

    updateSwapAccessGate(view);
    if (view === "messages") window.scrollTo(0, 0);
}

window.addEventListener("popstate", event => {
    if (client && event.state?.walletView) setView(event.state.walletView, true);
});

window.addEventListener("hashchange", () => {
    if (location.hash === "#hype-social" && client && currentView !== "messages") setView("messages", true);
});

function requiresConnection(view) {
    return appViews.has(view) || paymentViews.has(view) || ["home", "activity", "receive", "pay", "swap", "connected-apps", "messages"].includes(view);
}

function setConnectedUi(isConnected) {
    text("walletConnectionState", isConnected ? "Connected" : "Not connected");
    text("settingsConnectionState", isConnected ? "On" : "Off");
    renderWallets();

    $("disconnectButton").disabled = !isConnected;
    $("refreshBalanceButton").disabled = !isConnected;
    $("createInvoiceButton").disabled = !isConnected;
    $("payInvoiceButton").disabled = !isConnected;
    $("createForwardSwapButton").disabled = !isConnected;
    $("createReverseSwapButton").disabled = !isConnected;

    updateSwapAccessGate();
}

function setConnectionHealth(state, detail) {
    if (state === "connected") {
        text("walletConnectionState", "Connected");
        text("settingsConnectionState", "On");
        return;
    }
    if (state === "connecting") {
        text("walletConnectionState", "Connecting...");
        text("settingsConnectionState", "Connecting");
        return;
    }
    if (state === "degraded") {
        text("walletConnectionState", "Connection degraded");
        text("settingsConnectionState", detail ? `Degraded: ${detail}` : "Degraded");
        return;
    }
    text("walletConnectionState", "Not connected");
    text("settingsConnectionState", "Off");
}

function clearWalletInfo() {
    socialPanel.stopHome();
    socialPanel.close();
    text("walletBalance", "-");
    text("walletAlias", "");
    $("methodSummary").replaceChildren();
    walletAssetBalances = [];
    renderSelectedBalance();
    text("walletRelay", "-");
    text("walletPubkey", "-");
    text("settingsRelay", "-");
    text("settingsWalletPubkey", "-");
    walletCapabilities = null;
    walletInfo = null;
    $("connectionPermissions").replaceChildren();
    $("connectedSubscriptions").replaceChildren();
    text("permissionStatus", "");
    updateSchedulerAuthorizationUi();
    swapHistory = [];
    resetActivity();
    renderScheduler();
}

let permissionRevision = 0;

let permissionLoad;
function refreshConnectionPermissions(activeClient) {
    if (permissionLoad && permissionLoad.client === activeClient) return permissionLoad.promise;
    const load = { client: activeClient };
    permissionLoad = load;
    load.promise = readConnectionPermissions(activeClient).finally(() => {
        if (permissionLoad === load) permissionLoad = null;
    });
    return load.promise;
}

async function readConnectionPermissions(activeClient) {
    const revision = ++permissionRevision;
    walletCapabilities = null;
    walletInfo = null;
    updateSchedulerAuthorizationUi();
    appCard("nwcApp", "Checking access...");
    appCard("planApp", "Checking authorizations...");
    $("methodSummary").replaceChildren();
    text("permissionStatus", "Checking permissions…");
    text("authorizationStatus", "");
    $("connectedSubscriptions").replaceChildren();
    $("connectionPermissions").replaceChildren();
    try {
        // Older NwcKit versions only expose the encrypted method via request().
        const info = await (activeClient.getConnectionInfo?.() ?? activeClient.request("get_info", {}));
        if (!Array.isArray(info?.methods) || !info.methods.every(method => typeof method === "string")) {
            throw new Error("Missing connection permissions");
        }
        const capabilities = await activeClient.getCapabilities(info);
        if (client !== activeClient || revision !== permissionRevision) return;
        walletInfo = info;
        walletCapabilities = {
            ...capabilities,
            canCreateSubscriptionAuthorization: info.methods.includes("create_subscription_authorization"),
            canRevokeSubscriptionAuthorization: info.methods.includes("revoke_subscription_authorization")
        };
        updateSchedulerAuthorizationUi();
        renderConnectionMethods();
        if (appViews.has(currentView) && currentView !== "app-social") {
            await loadAuthorizations(activeClient, revision);
        }
    } catch {
        if (client !== activeClient || revision !== permissionRevision) return;
        appCard("nwcApp", "Permissions unavailable");
        appCard("planApp", "Status unavailable");
        renderLocalPlans("Provider unavailable. Only local records are shown.");
        text("permissionStatus", "Permissions unavailable. Open Apps to retry.");
        updateSchedulerAuthorizationUi();
    }
}

function currentSubscriptions() {
    const owner = getCustomerPubkey();
    return subscriptions.filter(item => owner && item?.ownerPubkey === owner &&
        item.walletPubkey === connection?.walletPubkey);
}

function schedulerRecords() {
    return currentSubscriptions();
}

function renderConnectionMethods() {
    const permissions = $("connectionPermissions");
    permissions.replaceChildren();
    const methods = new Set(walletInfo?.methods ?? []);
    appCard("nwcApp", "Connected", true);
    const labels = {
        get_info:"Read wallet information", get_balance:"Read your balance", get_budget:"Read spending limits",
        list_transactions:"View payment history", lookup_invoice:"Check invoice status",
        make_invoice:"Create Lightning invoices", pay_invoice:"Pay Lightning invoices",
        pay_keysend:"Send direct payments", multi_pay_invoice:"Pay multiple invoices",
        multi_pay_keysend:"Send multiple direct payments", create_swap:"Start swaps", get_swap:"Check swap status",
        refresh_swap:"Refresh swaps", list_authorizations:"View authorizations",
        create_subscription_authorization:"Authorize recurring payments",
        revoke_subscription_authorization:"Revoke recurring payments",
        pay_subscription_invoice:"Pay authorized subscription invoices", revoke_subscription:"Revoke a subscription",
        get_taproot_asset_balances:"Read asset balances", pay_taproot_asset_invoice:"Pay asset invoices",
        make_taproot_asset_invoice:"Create asset invoices"
    };
    text("permissionStatus", methods.size ? "Your provider allows this wallet connection to perform the following actions." : "No permissions reported.");
    for (const method of methods) {
        const description = document.createElement("p");
        description.textContent = Object.hasOwn(labels,method) ? labels[method] : "Additional permission. See technical details.";
        $("methodSummary").append(description);
    }
    for (const method of methods) {
        const row = document.createElement("div");
        row.className = "info-row";
        const name = document.createElement("strong");
        name.textContent = method;
        row.append(name);
        permissions.append(row);
    }

}

async function loadAuthorizations(activeClient, revision) {
    const list = $("connectedSubscriptions");
    list.replaceChildren();
    if (walletInfo.methods.includes("list_authorizations")) {
        text("authorizationStatus", "Checking provider records…");
        try {
            const result = await activeClient.request("list_authorizations", {});
            if (client !== activeClient || revision !== permissionRevision) return;
            const grants = result.authorizations;
            if (!Array.isArray(grants)) throw new Error("Missing authorizations");
            const rows = grants.map(grant => authorizationRow(grant, activeClient, revision));
            list.replaceChildren(...rows);
            appCard("planApp", rows.length ? rows.length + (rows.length === 1 ? " authorization" : " authorizations") : "No authorizations", !!rows.length, !rows.length);
            text("authorizationStatus", rows.length ? "Authorizations reported by your wallet provider." : "No enabled authorizations.");
            return;
        } catch {
            if (client !== activeClient || revision !== permissionRevision) return;
            return renderLocalPlans("Provider unavailable. Only local records are shown.");
        }
    }
    renderLocalPlans("Local records only. Use Payments to manage.");
}

function renderLocalPlans(message) {
    text("authorizationStatus", message);
    const list = $("connectedSubscriptions");
    list.replaceChildren();
    const records = currentSubscriptions();
    const dedicated = walletCapabilities?.canPaySubscriptionInvoice;
    appCard("planApp", dedicated ? "Dedicated connection" : records.length ? records.length + (records.length === 1 ? " local record" : " local records") : "No local records",
        !!dedicated, !records.length && !dedicated);
    if (!records.length) {
        setEmptyList("connectedSubscriptions", "No local records for this wallet.");
    }
    for (const record of records) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "settings-row";
        const label = document.createElement("span");
        label.textContent = record.description || shorten(record.subscriptionId, 8, 8);
        const details = document.createElement("strong");
        const state = record.status === "revoked" ? "Revoked"
            : Date.parse(record.expiresAt) <= Date.now() ? "Expired" : `Until ${record.expiresDate}`;
        details.textContent = `${record.maxSinglePayment} ${record.unit} max · ${state}`;
        button.append(label, details);
        button.addEventListener("click", () => {
            selectSubscription(record);
        });
        list.append(button);
    }
}

function authorizationRow(grant, activeClient, revision) {
    if (!grant.authorization_id || !grant.subscription_id || !Array.isArray(grant.methods)) {
        throw new Error("Incomplete authorization");
    }
    const row = document.createElement("details");
    row.className = "authorization-row";
    const summary = document.createElement("summary");
    const expires = Date.parse(grant.expires_at);
    const state = Number.isFinite(expires)
        ? (expires <= Date.now() ? "Expired" : "Until " + new Date(expires).toLocaleDateString())
        : "Expiry unavailable";
    const merchant = getContactName(grant.merchant_pubkey);
    const localPlan = currentSubscriptions().find(item => item.authorizationId === grant.authorization_id);
    summary.textContent = (merchant || localPlan?.description || "Recurring payment") + " · " + state;
    row.append(summary);
    const limits = [
        ["Access", grant.methods.includes("pay_subscription_invoice") ? "Pay subscription invoices" : "See technical details"],
        ["Per payment (sat)", grant.max_single_msat == null ? null : grant.max_single_msat / 1000],
        ["Per period", grant.max_period_spend == null ? null : `${grant.max_period_spend} ${grant.asset || ""}`],

    ];
    for (const [label, value] of limits) {
        if (value == null) continue;
        const line = document.createElement("p");
        line.textContent = `${label}: ${value}`;
        row.append(line);
    }
    const details = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = "Technical details";
    const info = document.createElement("p");
    info.textContent = [grant.subscription_id, grant.merchant_pubkey, ...grant.methods].filter(Boolean).join(" · ");
    details.append(title,info);
    row.append(details);
    if (!walletCapabilities.canRevokeSubscriptionAuthorization) return row;
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "danger-button full-width-action";
    revoke.textContent = "Revoke authorization";
    revoke.onclick = async () => {
        if (client !== activeClient || revision !== permissionRevision || revoke.disabled) return;
        if (!window.confirm(`Revoke recurring payments for ${grant.subscription_id}?`)) return;
        revoke.disabled = true;
        try {
            const notified = await revokeProviderGrant(activeClient, grant.subscription_id,
                grant.authorization_id, grant.merchant_pubkey);
            if (client !== activeClient || revision !== permissionRevision) return;
            row.remove();
            const count = $("connectedSubscriptions").childElementCount;
            appCard("planApp", count ? count + (count === 1 ? " authorization" : " authorizations") : "No authorizations", !!count, !count);
            text("authorizationStatus", notified ? "Authorization revoked." : "Revoked by provider. Could not notify Scheduler.");
            const local = currentSubscriptions().find(item => item.authorizationId === grant.authorization_id);
            if (local) upsertSubscription({ ...local, status: "revoked", revokedAt: Date.now() });
        } catch {
            if (client !== activeClient || revision !== permissionRevision) return;
            revoke.disabled = false;
            text("authorizationStatus", "Revocation could not be confirmed. Reopen Connected Apps to check.");
        }
    };
    row.append(revoke);
    return row;
}

function updateSchedulerAuthorizationUi() {
    const isDedicated = walletCapabilities?.canPaySubscriptionInvoice === true;
    const canCreate = walletCapabilities?.canCreateSubscriptionAuthorization === true;
    const canRevokeParent = walletCapabilities?.canRevokeSubscriptionAuthorization === true;
    const schedulerPubkey = walletInfo?.subscription_scheduler_pubkey;
    const selected = schedulerRecords().includes(selectedSubscription) ? selectedSubscription : null;
    text(
        "schedulerAuthorizationMode",
        !client
            ? "Not connected"
            : isDedicated
                ? "Dedicated recurring NWC"
                : canCreate && schedulerPubkey
                    ? "Ready"
                    : "Provider update required"
    );

    const unavailable = schedulerAsset !== "LNBTC" ? "Recurring payments are only available in LNBTC."
        : !walletCapabilities ? "Wallet permissions unavailable. Open Apps to check again."
        : isDedicated || !canCreate || !isNostrPubkey(schedulerPubkey || "") ? "This connection cannot set up recurring payments."
        : "";
    text("paymentAvailability", unavailable);
    const createButton = $("createSubscriptionAuthorizationButton");
    if (createButton) {
        createButton.disabled = approving || !client || !!unavailable;
    }

    $("dedicatedAccess").hidden = !isDedicated;
    $("startPayment").hidden = isDedicated;
    const revokeButton = $("revokeSubscriptionAuthorizationButton");
    if (revokeButton) {
        const canRevokeSelected = Boolean(selected && selected.status !== "revoked" && canRevokeParent);
        const canRevokeDedicated = isDedicated && walletCapabilities?.canRevokeSubscription === true;
        revokeButton.hidden = !canRevokeSelected && !canRevokeDedicated;
        revokeButton.disabled = !canRevokeSelected && !canRevokeDedicated;
    }
}

function startAppMessages() {
    stopAppMessages();

    if (!connection?.secret || !connection?.relayUrl) {
        return;
    }

    appMessages = new NostrPaymentMessages({
        privateKey: connection.secret,
        relays: [connection.relayUrl],
        timeoutMs: 15000
    });

    appMessages.onError(error => {
        console.warn("Scheduler message error:", error);
        if (paymentViews.has(currentView)) {
            status("schedulerStatus", error?.message || String(error), "error");
        }
    });
    appMessages.subscribe();
    text("schedulerCustomerPubkey", shorten(appMessages.pubkey, 16, 16));
}

function stopAppMessages() {
    try {
        appMessages?.close();
    } catch (err) {
        console.warn(err);
    }

    appMessages = null;
    text("schedulerCustomerPubkey", "-");
}

async function refreshBalance() {
    if (!client) return;

    walletAssetBalances = await loadAssetBalances();
    renderSelectedBalance();
}

async function loadAssetBalances() {
    try {
        const result = await client.request("get_taproot_asset_balances", {});
        if (Array.isArray(result?.balances)) {
            return result.balances;
        }
    } catch (err) {
        console.warn("Asset balances unavailable, falling back to get_balance.", err);
    }

    const balance = await client.getBalance();
    return [
        {
            asset: "LNBTC",
            unit: "sat",
            balance: String(balance.balance),
            available: String(balance.balance),
            status: "active"
        },
        {
            asset: "LNUSDT",
            unit: "USDT",
            balance: "0",
            available: "0",
            status: "unavailable"
        }
    ];
}

function renderSelectedBalance() {
    document.querySelectorAll("[data-balance-asset]").forEach(button => {
        const active = button.dataset.balanceAsset === activeBalanceAsset;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
    });

    const selected = walletAssetBalances.find(item => item.asset === activeBalanceAsset);
    if (!selected) {
        text("walletBalance", "-");
        text("walletAlias", "");
        return;
    }

    if (selected.status && selected.status !== "active") {
        text("walletBalance", "Not active");
        text("walletAlias", activeBalanceAsset === "LNUSDT" ? "USDT Lightning is not enabled yet" : selected.status);
        return;
    }

    const unit = selected.unit || (selected.asset === "LNBTC" ? "sat" : "USDT");
    const amount = selected.balance ?? selected.available ?? "0";
    text("walletBalance", `${formatBalanceAmount(amount, unit)} ${unit}`);
    text("walletAlias", "");
}

function formatBalanceAmount(amount, unit) {
    const raw = String(amount ?? "0");
    if (unit === "sat") {
        const value = Number(raw);
        return Number.isFinite(value) ? Math.trunc(value).toLocaleString("en-US") : raw;
    }

    const value = Number(raw);
    return Number.isFinite(value)
        ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })
        : raw;
}

function resetActivity() {
    activityRevision++;
    activityBusy = hasMore = false;
    transactions = [];
    nextOffset = 0;
    activityFilter = "all";
    text("activityNotice", "");
    renderActivity();
}

async function refreshTransactions(append = false) {
    if (!client || (append && activityBusy)) return;
    const source = client;
    const revision = ++activityRevision;
    const offset = append ? nextOffset : 0;
    const limit = currentView === "activity" ? 25 : 8;
    activityBusy = true;
    $("moreActivity").disabled = true;
    text("activityNotice", "Loading payments...");
    try {
        const result = await source.listTransactions({ limit, offset });
        if (revision !== activityRevision || source !== client) return;
        const batch = result?.transactions || [];
        const seen = new Set(append ? transactions.map(tx => tx.payment_hash).filter(Boolean) : []);
        const fresh = batch.filter(tx => !tx.payment_hash || !seen.has(tx.payment_hash));
        transactions = append ? transactions.concat(fresh) : fresh;
        nextOffset = offset + batch.length;
        hasMore = batch.length >= limit && fresh.length > 0;
        text("activityNotice", "");
    } catch {
        if (revision === activityRevision) text("activityNotice", "Lightning activity unavailable. Refresh to try again.");
    } finally {
        if (revision === activityRevision) {
            activityBusy = false;
            $("moreActivity").disabled = false;
            renderActivity();
        }
    }
}

function paymentRow(tx) {
    const sent = tx.type === "outgoing";
    const time = tx.settled_at || tx.created_at;
    return {
        kind: sent ? "outgoing" : "incoming", time: time * 1000 || 0,
        title: sent ? "Sent payment" : "Received payment",
        meta: formatTime(time),
        amount: (sent ? "-" : "+") + formatSats(tx.amount),
        amountType: sent ? "outgoing" : "incoming",
        statusText: tx.state || (tx.settled || tx.settled_at ? "settled" : "pending"),
        details: [["Description", tx.description], ["Fee", tx.fees_paid == null ? "" : formatSats(tx.fees_paid)], ["Payment hash", tx.payment_hash]]
    };
}

function swapRow(swap) {
    const outgoing = swap.direction?.endsWith("_to_onchain");
    const time = new Date(swap.createdAt).getTime();
    return {
        kind: "swap", time,
        title: swap.sendAsset && swap.receiveAsset ? swap.sendAsset + " to " + swap.receiveAsset
            : outgoing ? "Lightning to BTC" : "BTC to Lightning",
        meta: "Swap · " + formatTime(time / 1000),
        amount: swap.amountUnit === "usdt" ? swap.amountSats + " USDT" : formatSats(swap.amountSats),
        amountType: outgoing ? "outgoing" : "incoming",
        statusText: swap.status || "pending",
        details: [["Swap ID", swap.swapId]]
    };
}

function activityEntry(row) {
    const entry = document.createElement("details");
    entry.className = "entry";
    const summary = document.createElement("summary");
    summary.append(createHistoryItem(row));
    entry.append(summary);
    const fields = [["Date", row.time && new Date(row.time).toLocaleString()], ...row.details];
    for (const [label, value] of fields) {
        if (!value) continue;
        const line = document.createElement("p");
        line.textContent = label + ": " + value;
        entry.append(line);
    }
    return entry;
}

function renderActivity() {
    const rows = transactions.map(paymentRow).concat(swapHistory.map(swapRow)).sort((a,b) => b.time - a.time);
    const filtered = rows.filter(row => activityFilter === "all" || row.kind === activityFilter);
    for (const [id, items] of [["recentList", rows.slice(0, 5)], ["activityList", filtered]]) {
        $(id).replaceChildren(...items.map(activityEntry));
        if (!items.length) setEmptyList(id, $("activityNotice").textContent || "No matching activity.");
    }
    for (const button of document.querySelectorAll("[data-filter]"))
        button.setAttribute("aria-pressed", String(button.dataset.filter === activityFilter));
    $("moreActivity").hidden = !hasMore || activityFilter === "swap";
}

function renderScheduler() {
    renderContactList();
    renderSubscriptionList();
}

function renderContactList() {
    const list = $("contactList");
    if (!list) return;

    list.innerHTML = "";
    if (!contacts.length) {
        setEmptyList("contactList", "No contacts yet.");
        return;
    }

    contacts.forEach(contact => {
        list.appendChild(createHistoryItem({
            title: contact.displayName || "Merchant",
            meta: `${contact.role || "merchant"} - ${shorten(contact.pubkey, 10, 10)}`,
            amount: contact.verified ? "verified" : "saved",
            amountType: contact.verified ? "incoming" : "",
            statusText: contact.source || "contact"
        }));
    });
}

function renderSubscriptionList() {
    const records = schedulerRecords();
    const plans = records.filter(record => record.billingModel === "fixed_installments");
    renderPayments("installmentList", plans, "No installment plans yet.");
    renderPayments("subscriptionList", records.filter(record => record.billingModel !== "fixed_installments"), "No subscriptions yet.");
}

function renderPayments(id, records, empty) {
    const list = $(id);
    list.replaceChildren();
    if (!records.length) return setEmptyList(id, empty);
    records.forEach(subscription => {
        const merchant = contacts.find(item => item.pubkey === subscription.merchantPubkey);
        const billingModel = subscription.billingModel || "recurring_fixed";
        const modelLabel = billingModel === "fixed_installments"
            ? `${subscription.installmentCount || "?"} installments`
            : billingModel === "recurring_variable"
                ? "variable"
                : "fixed";
        const totalLabel = billingModel === "fixed_installments" && subscription.totalAmount
            ? ` · total ${subscription.totalAmount} ${subscription.asset === "LNUSDT" ? "USDT" : "sat"}`
            : "";
        const item = createHistoryItem({
            title: merchant?.displayName || subscription.description || "Subscription",
            meta: `${modelLabel} · ${subscription.interval || "-"}${totalLabel}`,
            amount: subscription.asset === "LNUSDT"
                ? `${Number(subscription.amount || 0).toLocaleString("en-US")} USDT`
                : formatSats(subscription.amount),
            amountType: "outgoing",
            statusText: subscription.ownerPubkey ? "Local · " + subscription.status : "Legacy · unlinked"
        });

        const button = document.createElement("button");
        button.className = "record-button";
        button.type = "button";
        button.append(item);
        button.onclick = () => selectSubscription(subscription);
        list.append(button);
    });
}

function renderTerms(target, record) {
    const unit = record.asset === "LNUSDT" ? "USDT" : "sats";
    const money = n => n == null ? "" : n + " " + unit;
    const rows = [
        ["Merchant", record.merchantName || getContactName(record.merchantPubkey) || "Unnamed"],
        ["Public key", record.merchantPubkey],
        ["Description", record.description],
        ["Payment type", ({fixed_installments:"Installments", recurring_variable:"Variable", recurring_fixed:"Fixed"})[record.billingModel]],
        ["Amount", money(record.amount)], ["Frequency", record.interval],
        ["Installments", record.installmentCount], ["Total", money(record.totalAmount)],
        ["Per payment limit", money(record.maxSinglePayment)], ["Period limit", money(record.maxPeriodSpend)],
        ["First payment", record.nextDueDate], ["Expires", record.expiresDate], ["Saved status", record.status]
    ];
    $(target).replaceChildren();
    for (const [label, value] of rows) {
        if (!value) continue;
        const row = document.createElement("div");
        row.className = "info-row";
        const title = document.createElement("span");
        const detail = document.createElement("strong");
        title.textContent = label;
        detail.textContent = value;
        row.append(title, detail);
        $(target).append(row);
    }
}

function selectSubscription(subscription) {
    if (!schedulerRecords().includes(subscription)) return;
    selectedSubscription = subscription;
    renderTerms("paymentSummary", subscription);
    $("paymentBack").dataset.viewTarget = currentView === "app-scheduler" ? "app-scheduler"
        : subscription.billingModel === "fixed_installments" ? "installments" : "subscriptions";
    setView("payment-details");
}

function reviewPayment(record) {
    renderTerms("reviewTerms", record);
    const dialog = $("paymentReview");
    dialog.returnValue = "cancel";
    return new Promise(resolve => {
        dialog.addEventListener("close", () => resolve(dialog.returnValue === "approve"), {once:true});
        dialog.showModal();
    });
}

function resetPaymentFields() {
    for (const field of document.querySelectorAll('[data-view="new-payment"] input, [data-view="new-payment"] textarea'))
        field.value = field.defaultValue;
    for (const select of document.querySelectorAll('[data-view="new-payment"] select')) select.selectedIndex = 0;
    delete $("schedulerOfferReferenceInput").dataset.offerId;
    $("verifiedSubscriptionOffer").hidden = true;
    setDefaultSchedulerDates();
    setSchedulerAsset("LNBTC");
}

function getContactName(pubkey) {
    return contacts.find(item => item.pubkey === pubkey)?.displayName || "";
}

function getCustomerPubkey() {
    return appMessages?.pubkey || "";
}

function setDefaultSchedulerDates() {
    if (!$("schedulerNextDueInput")?.value) {
        value("schedulerNextDueInput", todayIsoDate());
    }
    if (!$("schedulerExpiresInput")?.value) {
        const expiry = new Date();
        expiry.setFullYear(expiry.getFullYear() + 1);
        value("schedulerExpiresInput", toIsoDate(expiry));
    }
}

async function loadScannedSubscriptionOffer(referenceValue) {
    const reference = (referenceValue || $("schedulerOfferReferenceInput").value).trim();
    if (!reference) {
        status("schedulerStatus", "Scan or paste a subscription offer first.", "error");
        return;
    }

    try {
        $("verifiedSubscriptionOffer").hidden = true;
        delete $("schedulerOfferReferenceInput").dataset.offerId;
        status("schedulerStatus", "Verifying offer...", "info");
        const fallbackRelays = connection?.relayUrl ? [connection.relayUrl] : [];
        const source = client;
        const verified = await loadSubscriptionOffer(reference, fallbackRelays);
        if (source !== client || currentView !== "new-payment" || approving || $("schedulerOfferReferenceInput").value.trim() !== reference) return;
        const offer = verified.offer;
        if (offer.validUntil && new Date(offer.validUntil).getTime() <= Date.now()) {
            throw new Error("This merchant subscription offer has expired.");
        }

        value("schedulerOfferReferenceInput", reference);
        $("schedulerOfferReferenceInput").dataset.offerId = offer.offerId;
        value("schedulerMerchantNameInput", offer.merchantName);
        value("schedulerMerchantPubkeyInput", verified.merchantPubkey);
        value(
            "schedulerSubscriptionIdInput",
            `${offer.offerId.slice(0, 80)}.${crypto.randomUUID()}`
        );
        value("schedulerBillingModelInput", offer.billingModel || "recurring_fixed");
        updateSchedulerBillingModelUi();
        setSchedulerAsset(offer.asset);
        value("schedulerAmountInput", offer.amount);
        value("schedulerMaxSingleInput", offer.suggestedMaxSinglePayment ?? offer.amount);
        value("schedulerMaxPeriodInput", offer.suggestedMaxPeriodSpend ?? offer.amount);
        value("schedulerIntervalInput", offer.interval);
        if (offer.totalAmount !== undefined) value("schedulerTotalAmountInput", offer.totalAmount);
        if (offer.installmentCount !== undefined) value("schedulerInstallmentCountInput", offer.installmentCount);
        if (offer.firstDueAt) value("schedulerNextDueInput", offer.firstDueAt.slice(0, 10));
        value("schedulerDescriptionInput", offer.description);
        if (offer.authorizationExpiresAt) {
            value("schedulerExpiresInput", offer.authorizationExpiresAt.slice(0, 10));
        }

        text("verifiedOfferTitle", offer.merchantName);
        text(
            "verifiedOfferDetails",
            `${offer.description} · ${offer.billingModel || "recurring_fixed"} · ${offer.amount} ${offer.unit} · ${offer.interval} · ${shorten(verified.merchantPubkey, 10, 10)}`
        );
        $("verifiedSubscriptionOffer").hidden = false;
        status("schedulerStatus", "Merchant signature verified. Review the limits before authorizing.", "success");
    } catch (err) {
        console.error(err);
        $("verifiedSubscriptionOffer").hidden = true;
        status("schedulerStatus", err?.message || String(err), "error");
    }
}

async function refreshSwapHistory() {
    if (!client || !swapHistory.length) {
        renderActivity();
        return;
    }

    const source = client;
    const original = swapHistory;
    const updated = [];
    for (const swap of original) {
        try {
            if (client !== source) return;
            const status = await source.getSwapStatus({ swapId: swap.swapId });
            updated.push({
                ...swap,
                status: status?.status || swap.status,
                updatedAt: Date.now()
            });
        } catch (err) {
            console.warn(err);
            updated.push(swap);
        }
    }

    if (source !== client || swapHistory !== original) return;
    swapHistory = updated;
    saveSwapHistory();
    renderActivity();
}

async function refreshHomeData() {
    await refreshBalance();
    await refreshTransactions();
    await refreshSwapHistory();
}

async function connectWallet() {
    const raw = $("nwcInput").value.trim();

    if (!raw) {
        status("nwcStringStatus", "Paste a wallet connection string.", "error");
        return;
    }

    if (addingWallet) return;
    try {
        addingWallet = true;
        await addCredential(raw, $("newWalletName").value);
    } catch (error) {
        status("nwcStringStatus", error.message, "error");
    } finally { addingWallet = false; renderWallets(); }
}

async function requestHostedWallet() {
    const button = $("createWalletNwcButton");
    if (addingWallet || (wallets().length && !$("allowCreate").checked)) return;
    try {
        const name = availableName($("newWalletName").value);
        if ($("nwcInput").value.trim()) throw new Error("Use Add to import the connection string, or clear it first.");
        if (!confirm("Create a new, separate wallet named “" + name + "”? Existing wallets will stay saved.")) return;
        addingWallet = true;
        button.disabled = true;
        status("nwcStringStatus", "Creating wallet...");

        const identity = generateNwcClientIdentity();
        const createResponse = await fetch(`${billingApiBaseUrl}/orders`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                orderType: "NostrWalletConnect",
                plan: "wallet",
                label: "NwcWallet",
                clientPubkey: identity.publicKey
            })
        });

        const order = await readApiResponse(createResponse);
        const orderId = order?.orderId || order?.id;

        if (!orderId) {
            throw new Error("Wallet order was not created.");
        }

        status("nwcStringStatus", "Provisioning wallet connection...");

        const statusResponse = await fetch(`${billingApiBaseUrl}/orders/${orderId}`);
        const result = await readApiResponse(statusResponse);
        const descriptor = result?.nwcConnection;

        if (!descriptor?.walletPubkey || !descriptor?.relayUrl ||
            descriptor?.clientPubkey?.toLowerCase() !== identity.publicKey.toLowerCase()) {
            throw new Error("The server returned an invalid wallet connection descriptor.");
        }

        const nwcString = buildNwcUri({
            walletPubkey: descriptor.walletPubkey,
            relayUrl: descriptor.relayUrl,
            secret: identity.secret
        });

        try {
            await addCredential(nwcString, name, true);
        } catch (error) {
            setView("nwc-string");
            value("nwcInput", nwcString);
            $("connectionDetails").open = true;
            throw new Error("New wallet created but not saved. Keep the string private and retry Add. " + error.message);
        }
    } catch (err) {
        console.error(err);
        status("nwcStringStatus", err?.message || String(err), "error");
    } finally {
        button.disabled = false;
        addingWallet = false;
        renderWallets();
    }
}

async function connectWithString(raw, offerUnlock = false) {
    if (connecting || !raw || raw !== savedString()) return false;
    connecting = true;
    renderWallets();
    try {
        status("nwcStringStatus", "Connecting...");
        const parsedConnection = parseNwcUri(raw);
        const rotation = await getProviderRotation(parsedConnection);

        if (rotation) {
            throw new Error("This connection has been retired by the provider. It remains saved. Select another wallet or add one.");
        }

        socialPanel.stopHome();
        socialPanel.close();
        connection = parsedConnection;
        loadSwapHistory();
        resetActivity();

        if (client) {
            try { await client.disconnect(); } catch {}
            client = null;
        }

        client = new NwcKit({
            connection,
            timeoutMs: 15000,
            onConnectionStateChange: setConnectionHealth
        });

        await client.connect();
        startAppMessages();
        selectedSubscription = null;
        resetPaymentFields();
        renderSubscriptionList();
        const info = await client.getInfo();
        refreshConnectionPermissions(client);
        await refreshHomeData();

        const relay = connection.relayUrl || "-";
        const pubkey = connection.walletPubkey || "-";

        text("walletRelay", shorten(relay, 18, 12));
        text("walletPubkey", shorten(pubkey));
        text("settingsRelay", relay);
        text("settingsWalletPubkey", shorten(pubkey, 16, 16));
        text("walletAlias", extractEmail(info?.alias));

        setConnectedUi(true);
        clearStatus("settingsStatus");
        clearStatus("nwcStringStatus");
        setView(location.hash === "#hype-social" ? "messages" : "home", true);

        if (offerUnlock) {
            await maybeOfferDeviceUnlock();
        }

        return true;
    } catch (err) {
        stopAppMessages();
        try { await client?.disconnect(); } catch {}
        client = null;
        connection = null;
        clearWalletInfo();
        setConnectedUi(false);
        setView("wallet");
        status("walletNotice", "Connection failed. The saved wallet is unchanged. " + (err?.message || ""), "error");
        return false;
    } finally {
        connecting = false;
        renderWallets();
    }
}

async function disconnectWallet() {
    try {
        if (client) await client.disconnect();
    } catch (err) {
        console.warn(err);
    }

    stopAppMessages();
    client = null;
    connection = null;
    walletCapabilities = null;
    clearWalletInfo();
    setConnectedUi(false);
    status("walletNotice", "Disconnected. All wallets remain saved.", "info");
}

async function createSubscriptionAuthorization() {
    if (!client || !appMessages) {
        status("schedulerStatus", "Connect your main wallet first.", "error");
        return;
    }
    if (walletCapabilities?.canCreateSubscriptionAuthorization !== true) {
        status("schedulerStatus", "The connected provider does not support dedicated recurring authorizations yet.", "error");
        return;
    }
    const schedulerPubkey = walletInfo?.subscription_scheduler_pubkey;
    if (!isNostrPubkey(schedulerPubkey)) {
        status("schedulerStatus", "The provider has not published a trusted scheduler identity.", "error");
        return;
    }
    if (schedulerAsset !== "LNBTC") {
        status("schedulerStatus", "LNUSDT recurring execution is gated until the Taproot Assets rail is active.", "error");
        return;
    }

    const merchantPubkey = $("schedulerMerchantPubkeyInput").value.trim().toLowerCase();
    const merchantName = $("schedulerMerchantNameInput").value.trim();
    const subscriptionId = $("schedulerSubscriptionIdInput").value.trim() || `sub_${crypto.randomUUID()}`;
    const amount = Number($("schedulerAmountInput").value);
    const billingModel = $("schedulerBillingModelInput").value || "recurring_fixed";
    const totalAmount = billingModel === "fixed_installments"
        ? Number($("schedulerTotalAmountInput").value)
        : null;
    const installmentCount = billingModel === "fixed_installments"
        ? Number($("schedulerInstallmentCountInput").value)
        : null;
    const maxSinglePayment = Number($("schedulerMaxSingleInput").value);
    const maxPeriodSpend = Number($("schedulerMaxPeriodInput").value);
    const interval = $("schedulerIntervalInput").value || "monthly";
    const nextDueDateValue = $("schedulerNextDueInput").value;
    const expiresDateValue = $("schedulerExpiresInput").value;
    const description = $("schedulerDescriptionInput").value.trim() || "Recurring payment";

    if (!isNostrPubkey(merchantPubkey)) {
        status("schedulerStatus", "Merchant pubkey must be a 64-character Nostr public key.", "error");
        return;
    }
    if (![amount, maxSinglePayment, maxPeriodSpend].every(Number.isFinite) ||
        amount <= 0 || amount > maxSinglePayment || maxSinglePayment > maxPeriodSpend) {
        status("schedulerStatus", "Use positive limits with amount ≤ maximum payment ≤ maximum period.", "error");
        return;
    }
    if (billingModel === "fixed_installments" &&
        (!Number.isFinite(totalAmount) || totalAmount <= 0 ||
         !Number.isInteger(installmentCount) || installmentCount <= 0 || installmentCount > 10000 ||
         totalAmount > amount * installmentCount || totalAmount <= amount * (installmentCount - 1))) {
        status("schedulerStatus", "Total, installment amount and number of installments are inconsistent.", "error");
        return;
    }
    if (!nextDueDateValue || !expiresDateValue || nextDueDateValue > expiresDateValue) {
        status("schedulerStatus", "Choose valid first-payment and expiry dates.", "error");
        return;
    }

    if (![amount, maxSinglePayment, maxPeriodSpend, totalAmount ?? 0].every(Number.isSafeInteger)) {
        status("schedulerStatus", "Enter whole numbers of sats for amounts and limits.", "error");
        return;
    }
    const grantOwner = connection;
    const grantAsset = schedulerAsset;
    const offerId = $("schedulerOfferReferenceInput").dataset.offerId || undefined;
    const approved = await reviewPayment({
        merchantName, merchantPubkey, billingModel, asset:schedulerAsset, amount, description,
        totalAmount, installmentCount, maxSinglePayment, maxPeriodSpend, interval,
        nextDueDate:nextDueDateValue, expiresDate:expiresDateValue
    });
    if (!approved || grantOwner !== connection || currentView !== "new-payment" || grantAsset !== schedulerAsset) return;
    const dedicatedIdentity = generateNwcClientIdentity();
    const ownerPubkey = getCustomerPubkey();
    const walletPubkey = connection.walletPubkey;
    const nextDueAt = new Date(`${nextDueDateValue}T09:00:00`).toISOString();
    const expiresAt = new Date(`${expiresDateValue}T23:59:59`).toISOString();
    const scheduleId = crypto.randomUUID();

    try {
        status("schedulerStatus", "Creating a restricted NWC authorization...");
        const descriptor = await client.request("create_subscription_authorization", {
            client_pubkey: dedicatedIdentity.publicKey,
            subscription_id: subscriptionId,
            merchant_pubkey: merchantPubkey,
            asset: grantAsset,
            billing_model: billingModel,
            amount: String(amount),
            total_amount: totalAmount === null ? undefined : String(totalAmount),
            installment_count: installmentCount ?? undefined,
            max_single_payment: String(maxSinglePayment),
            max_period_spend: String(maxPeriodSpend),
            expires_at: expiresAt,
            label: `Subscription ${merchantName || shorten(merchantPubkey, 8, 8)}`
        });
        if (!descriptor?.wallet_pubkey || !descriptor?.relay_url ||
            descriptor.client_pubkey?.toLowerCase() !== dedicatedIdentity.publicKey.toLowerCase()) {
            throw new Error("Provider returned an invalid subscription authorization descriptor.");
        }
        const dedicatedNwc = buildNwcUri({
            walletPubkey: descriptor.wallet_pubkey,
            relayUrl: descriptor.relay_url,
            secret: dedicatedIdentity.secret
        });
        await rememberGrant(grantOwner, dedicatedNwc);
        if (connection !== grantOwner) throw new Error("Wallet changed. Authorization not delivered.");
        await appMessages.send({
            recipientPubkey: schedulerPubkey,
            type: "subscription.authorization_granted",
            payload: {
                scheduleId,
                subscriptionId,
                clientPubkey: dedicatedIdentity.publicKey,
                merchantPubkey,
                asset: grantAsset,
                unit: grantAsset === "LNUSDT" ? "USDT" : "sat",
                amount: String(amount),
                billingModel,
                totalAmount: totalAmount === null ? undefined : String(totalAmount),
                installmentCount: installmentCount ?? undefined,
                maxSinglePayment: String(maxSinglePayment),
                maxPeriodSpend: String(maxPeriodSpend),
                interval,
                description,
                nextDueAt,
                expiresAt,
                nwcConnectionUri: dedicatedNwc
            }
        });

        if (connection !== grantOwner) return;
        upsertContact({
            pubkey: merchantPubkey,
            role: "merchant",
            displayName: merchantName || "Merchant",
            relayUrls: connection?.relayUrl ? [connection.relayUrl] : [],
            source: "subscription",
            createdAt: Date.now()
        });
        upsertSubscription({
            authorizationId: descriptor.connection_id,
            ownerPubkey,
            walletPubkey,
            expiresAt,
            scheduleId,
            subscriptionId,
            offerId,
            merchantPubkey,
            asset: grantAsset,
            unit: grantAsset === "LNUSDT" ? "USDT" : "sat",
            amount,
            billingModel,
            totalAmount,
            installmentCount,
            maxSinglePayment,
            maxPeriodSpend,
            interval,
            nextDueDate: nextDueDateValue,
            expiresDate: expiresDateValue,
            description,
            status: "active",
            createdAt: Date.now()
        });
        selectedSubscription = currentSubscriptions().find(item => item.subscriptionId === subscriptionId);
        resetPaymentFields();
        renderScheduler();
        if (currentView === "new-payment" && selectedSubscription) selectSubscription(selectedSubscription);
        status("schedulerStatus", "Payment authorized and sent to the scheduler.", "success");
    } catch (err) {
        console.error(err);
        status("schedulerStatus", err?.message || String(err), "error");
    }
}

async function revokeProviderGrant(activeClient, subscriptionId, authorizationId, merchantPubkey) {
    const schedulerPubkey = walletInfo?.subscription_scheduler_pubkey;
    const messenger = appMessages;
    const result = await activeClient.request("revoke_subscription_authorization", {
        subscription_id: subscriptionId,
        authorization_id: authorizationId,
        reason: "Revoked by the user from NwcWallet."
    });
    if (result.revoked !== true) throw new Error("No matching authorization. Check Connected Apps.");
    if (!messenger || messenger !== appMessages || !isNostrPubkey(schedulerPubkey)) return false;
    try {
        await messenger.send({
            recipientPubkey: schedulerPubkey,
            type: "subscription.revoke",
            payload: {
                subscriptionId,
                merchantPubkey,
                customerPubkey: messenger.pubkey,
                reason: "Revoked by the user from NwcWallet.",
                createdAt: new Date().toISOString()
            }
        });
        return true;
    } catch {
        return false;
    }
}

async function revokeCurrentSubscriptionAuthorization() {
    if (!client) {
        status("schedulerStatus", "Connect your wallet first.", "error");
        return;
    }

    if (walletCapabilities?.canPaySubscriptionInvoice === true &&
        walletCapabilities?.canRevokeSubscription === true) {
        const confirmed = window.confirm("Revoke this dedicated recurring-payment authorization?");
        if (!confirmed) return;
        try {
            await client.revokeSubscription({ reason: "Revoked by the user from NwcWallet." });
            await disconnectWallet();
            setView("wallet");
            status("walletNotice", "Authorization revoked. The connection is still saved.", "success");
        } catch (err) {
            status("schedulerStatus", err?.message || String(err), "error");
        }
        return;
    }

    const subscription = schedulerRecords().includes(selectedSubscription) ? selectedSubscription : null;
    if (!subscription || walletCapabilities?.canRevokeSubscriptionAuthorization !== true) {
        status("schedulerStatus", "This connection has no recurring-payment authorization to revoke.", "error");
        return;
    }

    if (!subscription.authorizationId && walletInfo?.methods.includes("list_authorizations")) {
        setView("app-scheduler");
        return;
    }
    const confirmed = window.confirm(
        (subscription.ownerPubkey ? "" : "This older record has no verified wallet link. Check the current wallet first.\n") +
        `Revoke the recurring authorization for ${subscription.description || subscription.subscriptionId}?`
    );
    if (!confirmed) return;

    try {
        status("schedulerStatus", "Revoking authorization...");
        const activeClient = client;
        const notified = await revokeProviderGrant(activeClient, subscription.subscriptionId,
            subscription.authorizationId, subscription.merchantPubkey);
        if (client !== activeClient) return;
        upsertSubscription({ ...subscription, status: "revoked", revokedAt: Date.now() });
        if (selectedSubscription === subscription) {
            selectedSubscription = schedulerRecords().find(item => item.subscriptionId === subscription.subscriptionId &&
                item.ownerPubkey === subscription.ownerPubkey && item.walletPubkey === subscription.walletPubkey);
            if (selectedSubscription) renderTerms("paymentSummary", selectedSubscription);
        }
        updateSchedulerAuthorizationUi();
        renderScheduler();
        status("schedulerStatus", notified ? "Recurring-payment authorization revoked."
            : "Revoked by provider. Could not notify Scheduler.", "success");
    } catch (err) {
        console.error(err);
        status("schedulerStatus", err?.message || String(err), "error");
    }
}

async function createInvoice() {
    if (!client) {
        status("receiveStatus", "Wallet not connected.", "error");
        setView("nwc-string");
        return;
    }

    const amount = Number($("receiveAmountInput").value);
    const memo = $("receiveMemoInput").value.trim();

    if (!Number.isFinite(amount) || amount <= 0) {
        status("receiveStatus", "Invalid amount.", "error");
        return;
    }

    try {
        status("receiveStatus", "Creating invoice...");
        const result = receiveAsset === "LNUSDT"
            ? await client.request("make_taproot_asset_invoice", {
                asset: "LNUSDT",
                amount,
                unit: "USDT",
                description: memo || "NwcWallet USDT invoice"
            })
            : await client.makeInvoice({
                amount,
                description: memo || "NwcWallet invoice"
            });

        lastCreatedInvoice = result?.invoice || "";
        InvoiceQr.update("createdInvoiceQrWrap", "createdInvoiceQrImage", lastCreatedInvoice);
        $("createdInvoiceQrWrap").hidden = !lastCreatedInvoice;
        $("createdInvoiceSummary").hidden = !lastCreatedInvoice;
        text("createdInvoiceShort", shorten(lastCreatedInvoice, 12, 12));
        $("copyCreatedInvoiceButton").disabled = !lastCreatedInvoice;
        $("useCreatedInvoiceButton").disabled = !lastCreatedInvoice;
        status("receiveStatus", "Invoice ready.", "success");
        await refreshTransactions();
    } catch (err) {
        console.error(err);
        status("receiveStatus", err?.message || String(err), "error");
    }
}

async function payInvoice() {
    if (!client) {
        status("payStatus", "Wallet not connected.", "error");
        setView("nwc-string");
        return;
    }

    const invoice = $("payInvoiceInput").value.trim();
    if (!invoice) {
        status("payStatus", "Paste an invoice.", "error");
        return;
    }

    try {
        status("payStatus", "Paying...");
        const payment = payAsset === "LNUSDT"
            ? await client.request("pay_taproot_asset_invoice", {
                asset: "LNUSDT",
                invoice
            })
            : await client.payInvoice({ invoice });
        const serviceFee = Number(payment?.service_fee_paid || 0);
        status(
            "payStatus",
            serviceFee > 0
                ? `Payment sent. Service fee ${formatSats(serviceFee)}.`
                : "Payment sent.",
            "success"
        );
        await refreshHomeData();
    } catch (err) {
        console.error(err);
        if (["TIMEOUT", "RELAY_TIMEOUT", "RELAY_ERROR", "DISCONNECTED", "PAYMENT_UNKNOWN"].includes(err?.code)) {
            status("payStatus", "Payment outcome is uncertain. Do not retry while the wallet verifies it.", "error");
            if (payAsset === "LNBTC") {
                try {
                    const lookup = await client.lookupInvoice({ invoice });
                    if (lookup?.state === "settled") {
                        status("payStatus", "Payment verified as sent after reconnecting.", "success");
                        await refreshHomeData();
                    }
                } catch (lookupError) {
                    console.warn("Payment reconciliation is still pending", lookupError);
                }
            }
            return;
        }
        status("payStatus", err?.message || String(err), "error");
    }
}

function setReceiveAsset(asset) {
    receiveAsset = asset === "LNUSDT" ? "LNUSDT" : "LNBTC";
    document.querySelectorAll("[data-receive-asset]").forEach(button => {
        const active = button.dataset.receiveAsset === receiveAsset;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
    });

    text("receiveAmountLabel", receiveAsset === "LNUSDT" ? "Amount USDT" : "Amount sats");
    $("receiveAmountInput").min = receiveAsset === "LNUSDT" ? "0.01" : "1";
    $("receiveAmountInput").step = receiveAsset === "LNUSDT" ? "0.01" : "1";
    if (receiveAsset === "LNUSDT" && Number($("receiveAmountInput").value) >= 1000) {
        value("receiveAmountInput", "1.00");
    }
    if (receiveAsset === "LNBTC" && Number($("receiveAmountInput").value) < 1) {
        value("receiveAmountInput", "1000");
    }
    text("createdInvoiceShort", "-");
    lastCreatedInvoice = "";
    InvoiceQr.update("createdInvoiceQrWrap", "createdInvoiceQrImage", "");
    $("createdInvoiceSummary").hidden = true;
    $("copyCreatedInvoiceButton").disabled = true;
    $("useCreatedInvoiceButton").disabled = true;
    status("receiveStatus", "");
}

function setPayAsset(asset) {
    payAsset = asset === "LNUSDT" ? "LNUSDT" : "LNBTC";
    document.querySelectorAll("[data-pay-asset]").forEach(button => {
        const active = button.dataset.payAsset === payAsset;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
    });

    text("payInvoiceLabel", payAsset === "LNUSDT" ? "USDT Lightning invoice" : "Lightning invoice");
    $("payInvoiceInput").placeholder = payAsset === "LNUSDT" ? "ln..." : "lnbc...";
    status("payStatus", "");
}

function setSchedulerAsset(asset) {
    schedulerAsset = asset === "LNUSDT" ? "LNUSDT" : "LNBTC";
    document.querySelectorAll("[data-scheduler-asset]").forEach(button => {
        const active = button.dataset.schedulerAsset === schedulerAsset;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", active ? "true" : "false");
    });
    const isUsdt = schedulerAsset === "LNUSDT";
    ["schedulerAmountInput", "schedulerMaxSingleInput", "schedulerMaxPeriodInput", "schedulerTotalAmountInput"].forEach(id => {
        const input = $(id);
        input.min = isUsdt ? "0.01" : "1";
        input.step = isUsdt ? "0.01" : "1";
    });
    updateSchedulerBillingModelUi();
    updateSchedulerAuthorizationUi();
    clearStatus("schedulerStatus");
}

function updateSchedulerBillingModelUi() {
    const model = $("schedulerBillingModelInput")?.value || "recurring_fixed";
    const unit = schedulerAsset === "LNUSDT" ? "USDT" : "sats";
    $("schedulerInstallmentFields").hidden = model !== "fixed_installments";
    text(
        "schedulerAmountLabel",
        model === "recurring_variable"
            ? `Maximum expected amount ${unit}`
            : model === "fixed_installments"
                ? `Installment amount ${unit}`
                : `Amount ${unit}`
    );
}

function setSwapMode(mode) {
    document.querySelectorAll("[data-swap-mode]").forEach(button => {
        button.classList.toggle("active", button.dataset.swapMode === mode);
    });

    $("forwardSwapPanel").hidden = false;
    $("reverseSwapPanel").hidden = true;
    updateSwapAssetUi();
}

function getSwapSendKey() {
    return swapSendAssetKey;
}

function getSwapReceiveKey() {
    return swapReceiveAssetKey;
}

function getSwapChoice(key) {
    return swapAssetChoices[key] || swapAssetChoices.btc_lightning;
}

function getSwapDirection(sendKey, receiveKey) {
    if (sendKey === "btc_onchain" && receiveKey === "btc_lightning") return "onchain_to_lightning";
    if (sendKey === "btc_lightning" && receiveKey === "btc_onchain") return "lightning_to_onchain";
    return `${sendKey}_to_${receiveKey}`;
}

function routeUsesInvoice(receiveKey) {
    return receiveKey === "btc_lightning" || receiveKey === "usdt_lightning";
}

function buildSwapRequest(amount, destination) {
    const sendKey = getSwapSendKey();
    const receiveKey = getSwapReceiveKey();
    const send = getSwapChoice(sendKey);
    const receive = getSwapChoice(receiveKey);
    const request = {
        direction: getSwapDirection(sendKey, receiveKey),
        sendAsset: send.asset,
        receiveAsset: receive.asset,
        amount: send.amountUnit === "sat" ? satsAmount(amount) : { value: String(amount), unit: "usdt" }
    };

    if (routeUsesInvoice(receiveKey)) {
        request.receiveInvoice = destination;
    } else {
        request.receiveAddress = destination;
    }

    return request;
}

function syncSwapAssetState(changedSide = "send") {
    if (swapSendAssetKey === swapReceiveAssetKey) {
        const replacement = Object.keys(swapAssetChoices).find(key => key !== (changedSide === "send" ? swapSendAssetKey : swapReceiveAssetKey));
        if (changedSide === "send") {
            swapReceiveAssetKey = replacement || "btc_lightning";
        } else {
            swapSendAssetKey = replacement || "btc_onchain";
        }
    }
}

function updateSwapAssetUi(changedSide = "send") {
    syncSwapAssetState(changedSide);

    const sendKey = getSwapSendKey();
    const receiveKey = getSwapReceiveKey();
    const send = getSwapChoice(sendKey);
    const receive = getSwapChoice(receiveKey);

    text("swapSendAssetLabel", send.label);
    text("swapReceiveAssetLabel", receive.label);
    text("swapAmountLabel", send.amountUnit === "sat" ? "Amount sats" : "Amount USDT");
    $("swapAmountInput").min = String(send.minAmount);
    if (!Number.isFinite(Number($("swapAmountInput").value)) || Number($("swapAmountInput").value) < send.minAmount) {
        value("swapAmountInput", send.defaultAmount);
    }

    text("swapDestinationLabel", receive.destinationLabel);
    text("swapDestinationLoadedLabel", receive.loadedLabel);
    $("swapInvoiceInput").placeholder = receive.destinationPlaceholder;
    $("swapInvoiceQrImage").alt = `${receive.label} destination QR`;
}

function resetSwapAssetDefaults() {
    swapSendAssetKey = "btc_onchain";
    swapReceiveAssetKey = "btc_lightning";
    updateSwapAssetUi("send");
}

function openAssetPicker(side) {
    activeAssetPickerSide = side === "receive" ? "receive" : "send";
    const blockedKey = activeAssetPickerSide === "send" ? swapReceiveAssetKey : swapSendAssetKey;
    const currentKey = activeAssetPickerSide === "send" ? swapSendAssetKey : swapReceiveAssetKey;

    text("assetPickerTitle", activeAssetPickerSide === "send" ? "Select send asset" : "Select receive asset");

    const list = $("assetPickerList");
    list.innerHTML = "";

    Object.entries(swapAssetChoices).forEach(([key, choice]) => {
        if (key === blockedKey) return;

        const button = document.createElement("button");
        button.type = "button";
        button.className = `asset-picker-option${key === currentKey ? " active" : ""}`;
        button.dataset.assetKey = key;
        button.innerHTML = `
            <span class="asset-picker-icon">${choice.icon}</span>
            <span class="asset-picker-copy">
                <strong>${choice.label}</strong>
                <small>${choice.name}</small>
            </span>
        `;
        button.addEventListener("click", () => chooseAsset(key));
        list.appendChild(button);
    });

    $("assetPickerModal").hidden = false;
}

function closeAssetPicker() {
    $("assetPickerModal").hidden = true;
}

function chooseAsset(key) {
    if (!swapAssetChoices[key]) return;

    if (activeAssetPickerSide === "send") {
        swapSendAssetKey = key;
    } else {
        swapReceiveAssetKey = key;
    }

    updateSwapAssetUi(activeAssetPickerSide);
    closeAssetPicker();
}

async function createForwardSwap() {
    if (!client) {
        status("swapStatus", "Wallet not connected.", "error");
        setView("nwc-string");
        return;
    }

    if (!hasEasyCryptoSendSwapAccess()) {
        updateSwapAccessGate("swap");
        status("swapStatus", "This feature requires an EasyCryptoSend swap-enabled connection.", "error");
        return;
    }

    const amount = Number($("swapAmountInput").value);
    const destination = $("swapInvoiceInput").value.trim();
    const sendKey = getSwapSendKey();
    const receiveKey = getSwapReceiveKey();
    const send = getSwapChoice(sendKey);
    const receive = getSwapChoice(receiveKey);

    if (!Number.isFinite(amount) || amount < send.minAmount) {
        status("swapStatus", send.amountUnit === "sat" ? "Minimum 25000 sats." : "Amount must be positive.", "error");
        return;
    }

    if (!destination) {
        status("swapStatus", `${receive.destinationLabel} required.`, "error");
        return;
    }

    try {
        status("swapStatus", "Creating swap...");
        const source = client;
        const swap = await source.createSwap(withSwapRequestId(buildSwapRequest(amount, destination)));
        pendingSwapAttempt = null;

        const resultValue = swap.depositAddress || swap.invoice || "";
        lastSwapDepositAddress = resultValue;
        if (source !== client) return;
        addSwapHistory({
            swapId: swap.swapId,
            direction: swap.direction || getSwapDirection(sendKey, receiveKey),
            amountSats: amount,
            amountUnit: send.amountUnit,
            status: swap.status || "pending",
            sendAsset: send.label,
            receiveAsset: receive.label,
            depositAddress: swap.depositAddress || "",
            invoice: swap.invoice || ""
        });
        value("swapAddressOutput", resultValue);
        updateSwapAddressPreview(resultValue, swap.bip21 || resultValue);
        status("swapStatus", resultValue ? "Swap instructions ready." : "Swap created.", "success");
    } catch (err) {
        console.error(err);
        status("swapStatus", err?.message || String(err), "error");
    }
}

async function createReverseSwap() {
    if (!client) {
        status("swapStatus", "Wallet not connected.", "error");
        setView("nwc-string");
        return;
    }

    if (!hasEasyCryptoSendSwapAccess()) {
        updateSwapAccessGate("swap");
        status("swapStatus", "This feature requires an EasyCryptoSend swap-enabled connection.", "error");
        return;
    }

    const amount = Number($("reverseSwapAmountInput").value);
    const address = $("reverseSwapAddressInput").value.trim();
    const sendAsset = getReverseSendAsset();
    const isUsdt = sendAsset.asset === "USDT";

    if (!Number.isFinite(amount) || amount <= 0 || (!isUsdt && amount < 25000)) {
        status("swapStatus", isUsdt ? "Amount must be positive." : "Minimum 25000 sats.", "error");
        return;
    }

    if (!address) {
        status("swapStatus", "Bitcoin address required.", "error");
        return;
    }

    try {
        status("swapStatus", "Creating withdrawal...");
        const source = client;
        const swap = await source.createSwap(withSwapRequestId(buildReverseSwapRequest(amount, address)));
        pendingSwapAttempt = null;

        const invoice = swap.invoice || "";
        if (source !== client) return;
        addSwapHistory({
            swapId: swap.swapId,
            direction: swap.direction || (isUsdt ? "taproot_assets_to_onchain" : "lightning_to_onchain"),
            amountSats: amount,
            status: swap.status || "pending",
            sendAsset: sendAsset.asset,
            lockupAddress: swap.lockupAddress || "",
            invoice
        });
        value("reverseSwapInvoiceOutput", invoice);
        InvoiceQr.update("reverseSwapQrWrap", "reverseSwapQrImage", invoice);
        $("reverseSwapQrWrap").hidden = !invoice;
        $("reverseSwapInvoiceSummary").hidden = !invoice;
        text("reverseSwapInvoiceShort", shorten(invoice, 12, 12));
        status("swapStatus", "Invoice ready.", "success");
    } catch (err) {
        console.error(err);
        status("swapStatus", err?.message || String(err), "error");
    }
}

async function pasteInto(id, statusId) {
    try {
        const clipboard = (await navigator.clipboard.readText()).trim();
        value(id, clipboard);
        if (id === "payInvoiceInput") {
            updatePayInvoicePreview(clipboard);
        }
        if (id === "swapInvoiceInput") {
            updateSwapInvoicePreview(clipboard);
        }
        if (id === "reverseSwapAddressInput") {
            updateReverseSwapAddressPreview(clipboard);
        }
        status(statusId, clipboard ? "Pasted." : "Clipboard empty.", clipboard ? "success" : "error");
    } catch (err) {
        console.error(err);
        status(statusId, "Clipboard unavailable.", "error");
    }
}

function updatePayInvoicePreview(invoice) {
    const hasInvoice = !!invoice;

    InvoiceQr.update("payInvoiceQrWrap", "payInvoiceQrImage", invoice);
    $("payInvoiceQrWrap").hidden = !hasInvoice;
    $("payInvoiceInput").hidden = hasInvoice;
    $("payInvoiceSummary").hidden = !hasInvoice;
    text("payInvoiceShort", shorten(invoice, 12, 12));
}

function updateSwapInvoicePreview(invoice) {
    const hasInvoice = !!invoice;

    InvoiceQr.update("swapInvoiceQrWrap", "swapInvoiceQrImage", invoice);
    $("swapInvoiceQrWrap").hidden = !hasInvoice;
    $("swapInvoiceInput").hidden = hasInvoice;
    $("swapInvoiceSummary").hidden = !hasInvoice;
    text("swapInvoiceShort", shorten(invoice, 12, 12));
}

function updateSwapAddressPreview(address, qrValue) {
    const hasAddress = !!address;

    InvoiceQr.update("swapAddressQrWrap", "swapAddressQrImage", qrValue || address);
    $("swapAddressQrWrap").hidden = !hasAddress;
    $("swapAddressSummary").hidden = !hasAddress;
    $("copySwapAddressButton").disabled = !hasAddress;
    text("swapAddressShort", shorten(address, 14, 14));
}

function updateReverseSwapAddressPreview(address) {
    const hasAddress = !!address;

    InvoiceQr.update("reverseSwapAddressQrWrap", "reverseSwapAddressQrImage", address);
    $("reverseSwapAddressQrWrap").hidden = !hasAddress;
    $("reverseSwapAddressInput").hidden = hasAddress;
    $("reverseSwapAddressSummary").hidden = !hasAddress;
    text("reverseSwapAddressShort", shorten(address, 14, 14));
}

async function applyScannedValue(targetId, rawValue) {
    const scannedValue = normalizeScannedValue(targetId, rawValue);
    value(targetId, scannedValue);

    if (targetId === "schedulerOfferReferenceInput") {
        await loadScannedSubscriptionOffer(scannedValue);
        return;
    }

    if (targetId === "payInvoiceInput") {
        updatePayInvoicePreview(scannedValue);
    }

    if (targetId === "swapInvoiceInput") {
        updateSwapInvoicePreview(scannedValue);
    }

    if (targetId === "reverseSwapAddressInput") {
        updateReverseSwapAddressPreview(scannedValue);
    }
}

function normalizeScannedValue(targetId, rawValue) {
    const value = (rawValue || "").trim();

    if (targetId === "payInvoiceInput" || targetId === "swapInvoiceInput") {
        return value.toLowerCase().startsWith("lightning:")
            ? value.slice("lightning:".length)
            : value;
    }

    if (targetId === "reverseSwapAddressInput" && value.toLowerCase().startsWith("bitcoin:")) {
        return value.slice("bitcoin:".length).split("?")[0];
    }

    return value;
}

async function requestCameraPermissionOnStartup() {
    if (localStorage.getItem(cameraPermissionPromptKey)) {
        return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        return;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false
        });
        stream.getTracks().forEach(track => track.stop());
        localStorage.setItem(cameraPermissionPromptKey, "1");
    } catch (err) {
        localStorage.removeItem(cameraPermissionPromptKey);
        console.warn("Camera permission was not granted:", err);
    }
}

async function openScanner(targetId, statusId) {
    if (!navigator.mediaDevices?.getUserMedia) {
        status(statusId, "Camera is not supported by this browser.", "error");
        return;
    }

    activeScanTarget = targetId;
    activeScanStatus = statusId;
    $("qrScannerOverlay").hidden = false;
    text("qrScannerBuild", appBuild);
    scannerStatus("Allow camera access.", "info");

    try {
        closeScanner(false);
        activeScanTarget = targetId;
        activeScanStatus = statusId;
        $("qrScannerOverlay").hidden = false;
        text("qrScannerBuild", appBuild);
        scannerStatus("Starting camera...", "info");

        const video = $("qrScannerVideo");
        try {
            scannerStream = await navigator.mediaDevices.getUserMedia({
                video: {
                    facingMode: { ideal: "environment" }
                },
                audio: false
            });
        } catch (err) {
            if (err?.name !== "OverconstrainedError" && err?.name !== "ConstraintNotSatisfiedError") {
                throw err;
            }

            scannerStream = await navigator.mediaDevices.getUserMedia({
                video: true,
                audio: false
            });
        }

        video.srcObject = scannerStream;
        video.setAttribute("playsinline", "true");
        await video.play();
        scannerStatus("Frame the QR code.", "info");

        qrReader = qrReader || new BrowserQRCodeReader();
        scannerControls = await qrReader.decodeFromVideoElement(
            video,
            async (result) => {
                if (!result) return;

                const scannedText = result.getText();
                const scanTarget = activeScanTarget;
                const scanStatus = activeScanStatus;
                closeScanner();
                await applyScannedValue(scanTarget, scannedText);
                if (scanTarget !== "schedulerOfferReferenceInput") {
                    status(scanStatus, "QR acquired.", "success");
                }
            }
        );

        setTimeout(() => {
            if (!scannerControls || video.videoWidth > 0) return;

            scannerStatus(
                "Camera did not start. Check browser permissions or use Paste.",
                "error"
            );
        }, 2500);
    } catch (err) {
        console.error(err);
        closeScanner(false);
        $("qrScannerOverlay").hidden = false;
        text("qrScannerBuild", appBuild);

        const message = getCameraErrorMessage(err);
        scannerStatus(message, "error");
        status(statusId, message, "error");
    }
}

function closeScanner(hideOverlay = true) {
    try {
        scannerControls?.stop();
    } catch (err) {
        console.warn(err);
    }

    scannerControls = null;
    if (scannerStream) {
        scannerStream.getTracks().forEach(track => track.stop());
        scannerStream = null;
    }

    const video = $("qrScannerVideo");
    if (video) {
        video.pause();
        video.srcObject = null;
    }

    activeScanTarget = null;
    activeScanStatus = null;
    if (hideOverlay) {
        $("qrScannerOverlay").hidden = true;
    }
}

async function copyText(textValue, statusId) {
    if (!textValue) {
        status(statusId, "Nothing to copy.", "error");
        return;
    }

    try {
        await navigator.clipboard.writeText(textValue);
        status(statusId, "Copied.", "success");
    } catch (err) {
        console.error(err);
        status(statusId, "Copy failed.", "error");
    }
}

function restoreSavedConnection() {
    return savedString();
}

function hideCredential() {
    $("privateWallet").open = false;
    value("selectedString", "");
}

function renderWallets() {
    const list = wallets();
    const selected = selectedWallet();
    text("activeWalletName", selected?.name || "Wallets");
    text("walletContext", selected?.name || "");
    $("walletContext").hidden = !selected;
    $("createCard").hidden = !!list.length && !$("allowCreate").checked;
    $("allowCreateBox").hidden = !list.length;
    text("settingsNwcStringState", list.length + " saved");
    $("privateWallet").hidden = !selected;
    $("reconnectSaved").hidden = !!client || !selected;
    $("reconnectSaved").disabled = connecting || addingWallet;
    $("disconnectButton").hidden = !client;
    $("disconnectButton").disabled = connecting;
    $("walletList").replaceChildren();
    for (const entry of list) {
        const current = entry.id === sessionId;
        const line = document.createElement("article");
        line.className = "wallet-line" + (current ? " selected" : "");
        const info = document.createElement("div");
        const label = document.createElement("strong");
        label.textContent = entry.name;
        const state = document.createElement("small");
        state.textContent = current ? (connecting ? "Connecting..." : client ? "Active" : "Selected") : "Saved";
        info.append(label,state);
        const actions = document.createElement("div");
        actions.className = "wallet-actions";
        function action(title, handler, styles = "secondary-button") {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = title;
            button.className = styles;
            button.disabled = connecting || approving || addingWallet;
            button.onclick = handler;
            actions.append(button);
        }
        if (!current) action("Use", () => switchWallet(entry), "primary-button");
        action("Rename", () => editWallet(entry,false));
        action("Remove", () => editWallet(entry,true), "secondary-button remove");
        line.append(info,actions);
        $("walletList").append(line);
    }
}

async function switchWallet(entry) {
    if (connecting || approving || addingWallet) return;
    if (!confirm("Switch to “" + entry.name + "”? The app will reopen with that wallet. Unsaved forms will close.")) return;
    try {
        await locked(() => chooseWallet(entry.id));
        history.replaceState(null, "", location.pathname + location.search);
        location.reload();
    } catch (error) { status("walletNotice", error.message, "error"); }
}

function editWallet(entry, remove) {
    clearStatus("actionNotice");
    text("walletActionTitle", remove ? "Remove wallet" : "Rename wallet");
    text("walletActionHelp", remove
        ? "Type “" + entry.name + "” to remove its connection from this device. Without a backup you may lose access. This does not revoke permissions or cancel payments."
        : "Only the name on this device will change.");
    value("walletActionName", remove ? "" : entry.name);
    text("confirmWalletAction", remove ? "Remove" : "Save");
    $("confirmWalletAction").classList.toggle("remove", remove);
    $("walletForm").onsubmit = async event => {
        event.preventDefault();
        const name = $("walletActionName").value.trim();
        try {
            if (remove && name !== entry.name) throw new Error("Type the exact wallet name.");
            await locked(() => remove ? removeWallet(entry.id, name) : renameWallet(entry.id,name));
            $("walletAction").close();
            if (remove && entry.id === sessionId) {
                location.reload();
                return;
            }
            renderWallets();
        } catch (error) { status("actionNotice", error.message, "error"); }
    };
    $("walletAction").showModal();
    $("walletActionName").select();
}

async function addCredential(nwcString, name, created = false) {
    const result = await locked(() => mergeWallets({name,nwcString}, {manual:!created}));
    value("nwcInput", "");
    value("newWalletName", "");
    if (result.first) {
        sessionId = currentWallet().id;
        loadSchedulerState();
        await connectWithString(nwcString, true);
    } else {
        setView("wallet");
        status("walletNotice", result.added.length ? "Saved " + result.added[0] + ". Choose Use to switch wallets." : "Wallet already saved.", "success");
    }
}

function maskBalance(hidden) {
        $("walletBalance").parentElement.classList.toggle("masked", hidden);
        $("maskBalance").setAttribute("aria-pressed", String(hidden));
        $("maskBalance").setAttribute("aria-label", hidden ? "Show balance" : "Hide balance");
}

function wireEvents() {
    $("appsReload").onclick = () => setView("connected-apps");
    document.querySelectorAll("[data-view-target]").forEach(button => {
        button.addEventListener("click", () => {
            const target = button.dataset.viewTarget;
            if (button.closest(".app-view.active .view-head") && history.state?.previousView === target) {
                history.back();
                return;
            }
            setView(target);
        });
    });

    document.querySelectorAll("[data-swap-mode]").forEach(button => {
        button.addEventListener("click", () => setSwapMode(button.dataset.swapMode));
    });

    document.querySelectorAll("[data-balance-asset]").forEach(button => {
        button.addEventListener("click", () => {
            activeBalanceAsset = button.dataset.balanceAsset || "LNBTC";
            renderSelectedBalance();
        });
    });

    document.querySelectorAll("[data-receive-asset]").forEach(button => {
        button.addEventListener("click", () => setReceiveAsset(button.dataset.receiveAsset));
    });

    document.querySelectorAll("[data-pay-asset]").forEach(button => {
        button.addEventListener("click", () => setPayAsset(button.dataset.payAsset));
    });

    document.querySelectorAll("[data-scheduler-asset]").forEach(button => {
        button.addEventListener("click", () => setSchedulerAsset(button.dataset.schedulerAsset));
    });

    document.querySelectorAll("[data-scan-target]").forEach(button => {
        button.addEventListener("click", () => openScanner(button.dataset.scanTarget, button.dataset.scanStatus));
    });

    $("saveNwcStringButton").addEventListener("click", connectWallet);
    $("allowCreate").onchange = renderWallets;
    $("newWalletName").oninput = () => clearStatus("nwcStringStatus");
    $("createWalletNwcButton").addEventListener("click", requestHostedWallet);
    $("disconnectButton").addEventListener("click", disconnectWallet);
    $("refreshBalanceButton").addEventListener("click", async () => {
        try {
            await refreshHomeData();
        } catch (err) {
            console.error(err);
            status("nwcStringStatus", err?.message || String(err), "error");
        }
    });
    $("refreshActivity").onclick = async () => {
        $("refreshActivity").disabled = true;
        try { await Promise.all([refreshTransactions(), refreshSwapHistory()]); }
        finally { $("refreshActivity").disabled = false; }
    };
    $("moreActivity").onclick = () => refreshTransactions(true);
    for (const button of document.querySelectorAll("[data-filter]")) button.onclick = () => {
        activityFilter = button.dataset.filter;
        renderActivity();
    };
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) { $("connectionDetails").open = false; hideCredential(); }
    });
    $("reconnectSaved").onclick = async () => {
        const saved = restoreSavedConnection();
        if (saved && await unlockSavedConnectionBeforeConnect()) await connectWithString(saved, true);
    };
    $("restoreWallet").onclick = () => $("backupFileInput").click();
    maskBalance(localStorage.getItem("balanceHidden") === "1");
    $("maskBalance").onclick = () => {
        const hidden = $("maskBalance").getAttribute("aria-pressed") !== "true";
        maskBalance(hidden);
        localStorage.setItem("balanceHidden", hidden ? "1" : "0");
    };
    $("dedicatedAccess").onclick = () => {
        selectedSubscription = null;
        text("paymentSummary", "This wallet is connected through a dedicated recurring payment authorization.");
        $("paymentBack").dataset.viewTarget = "scheduler";
        setView("payment-details");
    };
    $("createSubscriptionAuthorizationButton").onclick = async () => {
        if (approving) return;
        approving = true;
        updateSchedulerAuthorizationUi();
        try { await createSubscriptionAuthorization(); }
        finally { approving = false; updateSchedulerAuthorizationUi(); }
    };
    document.querySelector('[data-view="new-payment"]').addEventListener("input", () => {
        $("verifiedSubscriptionOffer").hidden = true;
        delete $("schedulerOfferReferenceInput").dataset.offerId;
        clearStatus("schedulerStatus");
    });
    $("revokeSubscriptionAuthorizationButton").addEventListener("click", revokeCurrentSubscriptionAuthorization);
    $("loadSubscriptionOfferButton").addEventListener("click", () => loadScannedSubscriptionOffer());
    $("schedulerBillingModelInput").addEventListener("change", updateSchedulerBillingModelUi);
    $("schedulerAmountInput").addEventListener("change", event => {
        const amount = event.target.value;
        if (!$("schedulerMaxSingleInput").value) value("schedulerMaxSingleInput", amount);
        if (!$("schedulerMaxPeriodInput").value) value("schedulerMaxPeriodInput", amount);
    });

    $("createInvoiceButton").addEventListener("click", createInvoice);
    $("payInvoiceButton").addEventListener("click", payInvoice);
    $("createForwardSwapButton").addEventListener("click", createForwardSwap);
    $("createReverseSwapButton").addEventListener("click", createReverseSwap);
    $("swapSendAssetButton").addEventListener("click", () => openAssetPicker("send"));
    $("swapReceiveAssetButton").addEventListener("click", () => openAssetPicker("receive"));
    $("closeAssetPickerButton").addEventListener("click", closeAssetPicker);
    $("assetPickerModal").addEventListener("click", event => {
        if (event.target === $("assetPickerModal")) closeAssetPicker();
    });
    $("pasteNwcStringButton").addEventListener("click", () => pasteInto("nwcInput", "nwcStringStatus"));
    $("pastePayInvoiceButton").addEventListener("click", () => pasteInto("payInvoiceInput", "payStatus"));
    $("pasteSwapInvoiceButton").addEventListener("click", () => pasteInto("swapInvoiceInput", "swapStatus"));
    $("pasteReverseSwapAddressButton").addEventListener("click", () => pasteInto("reverseSwapAddressInput", "swapStatus"));
    $("copyCreatedInvoiceButton").addEventListener("click", () => copyText(lastCreatedInvoice, "receiveStatus"));
    $("copySwapAddressButton").addEventListener("click", () => copyText(lastSwapDepositAddress, "swapStatus"));
    $("useCreatedInvoiceButton").addEventListener("click", () => {
        value("payInvoiceInput", lastCreatedInvoice);
        updatePayInvoicePreview(lastCreatedInvoice);
        setView("pay");
    });

    $("payInvoiceInput").addEventListener("input", event => {
        const invoice = event.target.value.trim();
        updatePayInvoicePreview(invoice);
    });

    $("swapInvoiceInput").addEventListener("input", event => {
        const invoice = event.target.value.trim();
        updateSwapInvoicePreview(invoice);
    });

    $("reverseSwapAddressInput").addEventListener("input", event => {
        updateReverseSwapAddressPreview(event.target.value.trim());
    });

    $("createdInvoiceQrImage").addEventListener("click", () => copyText(lastCreatedInvoice, "receiveStatus"));
    $("reverseSwapQrImage").addEventListener("click", () => copyText($("reverseSwapInvoiceOutput").value.trim(), "swapStatus"));
    $("swapAddressQrImage").addEventListener("click", () => copyText(lastSwapDepositAddress, "swapStatus"));
    $("reverseSwapAddressQrImage").addEventListener("click", () => copyText($("reverseSwapAddressInput").value.trim(), "swapStatus"));
    $("cancelWalletAction").onclick = () => $("walletAction").close();
    $("privateWallet").ontoggle = () => value("selectedString", $("privateWallet").open ? savedString() : "");
    window.addEventListener("storage", event => {
        if (event.key && !event.key.startsWith("wallet-v1:")) return;
        if ((sessionId && !selectedWallet()) || (!sessionId && wallets().length)) location.reload();
        else renderWallets();
    });
    $("exportBackupButton").addEventListener("click", exportEncryptedBackup);
    $("importBackupButton").addEventListener("click", () => $("backupFileInput").click());
    $("backupFileInput").addEventListener("change", event => {
        pendingBackupFile = event.target.files?.[0] || null;
        if (pendingBackupFile) setView("backup");
        importEncryptedBackup(pendingBackupFile);
    });
    $("backupPasswordSubmitButton").addEventListener("click", submitBackupPassword);
    $("backupPasswordCancelButton").addEventListener("click", () => closeBackupPassword());
    $("backupPasswordInput").addEventListener("keydown", event => {
        if (event.key === "Enter") submitBackupPassword();
    });
    $("backupPasswordConfirmInput").addEventListener("keydown", event => {
        if (event.key === "Enter") submitBackupPassword();
    });
    $("closeScannerButton").addEventListener("click", closeScanner);
    $("themeToggleButton").addEventListener("click", toggleTheme);
    $("deviceUnlockToggleButton").addEventListener("click", toggleDeviceUnlock);
    $("deviceUnlockRetryButton").addEventListener("click", async () => {
        if (deviceUnlockOverlayMode === "setup") {
            const enabled = await enableDeviceUnlock("deviceUnlockStatus");
            if (enabled) hideDeviceUnlockOverlay();
            return;
        }
        const savedConnection = restoreSavedConnection();
        const unlocked = await unlockSavedConnectionBeforeConnect();
        if (unlocked && savedConnection) {
            await connectWithString(savedConnection, false);
        }
    });
    $("deviceUnlockForgetButton").addEventListener("click", () => {
        if (deviceUnlockOverlayMode === "setup") {
            hideDeviceUnlockOverlay();
            return;
        }
        showDeviceUnlockOverlay();
    });
    $("installAppButton").addEventListener("click", installPwa);
    $("dismissInstallButton").addEventListener("click", dismissInstallPrompt);
}

window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    showInstallPrompt("browser");
});

window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    localStorage.setItem(installPromptDismissedKey, "1");
    localStorage.removeItem(installPromptSnoozedUntilKey);
    hideInstallPrompt();
});

document.addEventListener("DOMContentLoaded", async () => {
    applyTheme(getInitialTheme());
    text("settingsAppVersion", appBuild);
    showInstallPrompt(isIosDevice() ? "ios" : "browser");
    requestCameraPermissionOnStartup();
    try {
        await locked(() => {
            migrateWallet();
            const initial = currentWallet();
            if (initial && localStorage.getItem(contactsKey) && !localStorage.getItem(contactsKey + ":" + initial.id)) {
                localStorage.setItem(contactsKey + ":" + initial.id, localStorage.getItem(contactsKey));
                localStorage.removeItem(contactsKey);
            }
        });
    } catch {
        text("walletConnectionState", "Wallet storage unavailable. Check browser storage and reopen the app.");
        return;
    }
    sessionId = currentWallet()?.id;
    loadSchedulerState();
    renderScheduler();
    setDefaultSchedulerDates();
    setSchedulerAsset("LNBTC");
    repairDeviceUnlockPromptState();
    const savedConnection = restoreSavedConnection();
    updateDeviceUnlockUi();
    clearWalletInfo();
    setConnectedUi(false);
    setSwapMode("forward");
    resetSwapAssetDefaults();
    $("copyCreatedInvoiceButton").disabled = true;
    $("useCreatedInvoiceButton").disabled = true;
    wireEvents();

    if (savedConnection) {
        const unlocked = await unlockSavedConnectionBeforeConnect();
        if (unlocked) {
            await connectWithString(savedConnection, false);
        }
    } else {
        setView("nwc-string");
    }
});
