import { tr } from "./i18n.mjs";
import { parseNwcUri } from "nwckit";
import { getPublicKey } from "nostr-tools/pure";

const encryptedBackupFormat = "nwcwallet-encrypted-backup";
const encryptedBackupVersion = 3;
const backupKdfIterations = 310000;
export function bytesToBase64Url(bytes) {
    const binary = Array.from(new Uint8Array(bytes), byte => String.fromCharCode(byte)).join("");
    return btoa(binary)
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
}

export function base64UrlToBytes(value) {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(base64);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
}

export function randomBytes(length = 32) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

async function deriveBackupKey(password, salt, usages) {
    const material = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(password),
        "PBKDF2",
        false,
        ["deriveKey"]
    );

    return crypto.subtle.deriveKey(
        {
            name: "PBKDF2",
            hash: "SHA-256",
            salt,
            iterations: backupKdfIterations
        },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        usages
    );
}

export async function encryptConnectionBackup(payload, password) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveBackupKey(password, salt, ["encrypt"]);
    const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        new TextEncoder().encode(JSON.stringify(payload))
    );

    return {
        format: encryptedBackupFormat,
        version: payload.wallets ? encryptedBackupVersion : 2,
        createdAt: new Date().toISOString(),
        kdf: {
            name: "PBKDF2",
            hash: "SHA-256",
            iterations: backupKdfIterations,
            salt: bytesToBase64Url(salt)
        },
        cipher: {
            name: "AES-GCM",
            iv: bytesToBase64Url(iv),
            data: bytesToBase64Url(encrypted)
        }
    };
}

export async function decryptConnectionBackup(backup, password) {
    if (backup?.format !== encryptedBackupFormat || ![1, 2, encryptedBackupVersion].includes(backup?.version)) {
        throw new Error(tr("This is not a supported NwcWallet backup."));
    }

    if (backup?.kdf?.name !== "PBKDF2" || backup?.kdf?.hash !== "SHA-256" ||
        backup?.kdf?.iterations !== backupKdfIterations || backup?.cipher?.name !== "AES-GCM") {
        throw new Error(tr("The backup uses unsupported encryption settings."));
    }

    const salt = base64UrlToBytes(backup.kdf.salt || "");
    const iv = base64UrlToBytes(backup.cipher.iv || "");
    const encrypted = base64UrlToBytes(backup.cipher.data || "");
    const key = await deriveBackupKey(password, salt, ["decrypt"]);

    try {
        const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, encrypted);
        const nwcString = new TextDecoder().decode(decrypted);
        const payload = backup.version === 1 ? { nwcString } : JSON.parse(nwcString);
        if (backup.version === 3) {
            if (!Array.isArray(payload.wallets) || !payload.wallets.length) throw new Error();
            for (const entry of payload.wallets) parseNwcUri(entry.nwcString);
        } else {
            parseNwcUri(payload.nwcString);
            if (payload.wallets) throw new Error();
        }
        return payload;
    } catch {
        throw new Error(tr("Wrong password or damaged backup."));
    }
}

const encoder = new TextEncoder();
const socialDomain = "ecs-hype-social-key-v1";

export function ownerKey(connection) {
    return getPublicKey(Uint8Array.from(connection.secret.match(/../g), byte => parseInt(byte, 16)));
}

export function socialStorage(connection) {
    return "hype-social-v1:" + connection.walletPubkey + ":" + ownerKey(connection);
}

export async function encryptionKey(connection, domain = socialDomain) {
    const material = await crypto.subtle.importKey("raw", encoder.encode(connection.secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({
        name: "HKDF", hash: "SHA-256", salt: encoder.encode(connection.walletPubkey),
        info: encoder.encode(domain)
    }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function unseal(connection, raw, domain) {
    const { iv, data } = JSON.parse(raw);
    const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(iv) },
        await encryptionKey(connection, domain), new Uint8Array(data));
    return new TextDecoder().decode(bytes);
}

function grantPrefix(connection) {
    return "nwc-grant-v1:" + connection.walletPubkey + ":" + ownerKey(connection) + ":";
}

export async function rememberGrant(connection, uri) {
    const id = ownerKey(parseNwcUri(uri));
    const iv = randomBytes(12);
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv },
        await encryptionKey(connection, "grant:" + id), encoder.encode(uri));
    saveConnectionData(new Map([[grantPrefix(connection) + id, JSON.stringify({ iv: [...iv], data: [...new Uint8Array(encrypted)] })]]));
}

// Keep the device key and delegated credentials sealed even inside the password-encrypted file.
export async function collectBackup(nwcString) {
    const connection = parseNwcUri(nwcString);
    const prefix = grantPrefix(connection);
    const grants = Object.keys(localStorage).filter(key => key.startsWith(prefix))
        .map(key => [key.slice(prefix.length), localStorage.getItem(key)]);
    const payload = { nwcString, social: localStorage.getItem(socialStorage(connection)), grants };
    await planRestore(payload);
    return payload;
}

export async function planRestore({ nwcString, social, grants = [] }) {
    const connection = parseNwcUri(nwcString);
    const writes = new Map();
    if (social != null) {
        const record = JSON.parse(await unseal(connection, social));
        if (!Array.isArray(record.key) || record.key.length !== 32 || !/^[a-f0-9]{64}$/.test(record.challenge))
            throw new Error(tr("Invalid Social identity."));
        getPublicKey(new Uint8Array(record.key));
        const key = socialStorage(connection);
        const existing = localStorage.getItem(key);
        if (existing && existing !== social) throw new Error(tr("This wallet already has a different Social identity. Restore on a clean device to keep both."));
        writes.set(key, social);
    }
    const prefix = grantPrefix(connection);
    for (const [id, raw] of grants) {
        const uri = await unseal(connection, raw, "grant:" + id);
        if (ownerKey(parseNwcUri(uri)) !== id) throw new Error(tr("Invalid subscription key."));
        if (!localStorage.getItem(prefix + id)) writes.set(prefix + id, raw);
    }
    return writes;
}

export function saveConnectionData(writes, expected = new Map()) {
    const changed = new Map();
    try {
        for (const [name, value] of writes) {
            const current = localStorage.getItem(name);
            if (current === value) continue;
            if (current !== (expected.get(name) ?? null)) throw new Error(tr("Local data changed. Retry restore."));
            localStorage.setItem(name, value);
            changed.set(name, current);
        }

    } catch (error) {
        for (const [name, old] of changed) {
            if (old === null) localStorage.removeItem(name);
            else localStorage.setItem(name, old);
        }
        throw error;
    }
}
