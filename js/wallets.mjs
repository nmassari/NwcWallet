import { tr } from "./i18n.mjs";
import { parseNwcUri } from "nwckit";
import { collectBackup, ownerKey, planRestore, saveConnectionData, socialStorage } from "./backup.mjs";

const legacy = "nwc_wallet_connection";
const prefix = "wallet-v1:credential:";
const labels = "wallet-v1:name:";
const active = "wallet-v1:active";

// Serialize changes across PWA windows. Only the active ID and labels are editable.
export function locked(task) {
    return navigator.locks.request("nwc-wallet-catalog", task);
}

export function wallets() {
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => {
        const id = key.slice(prefix.length);
        return {id, name:localStorage.getItem(labels + id) || "Wallet " + id.slice(0, 6), nwcString:localStorage.getItem(key)};
    }).sort((a,b) => a.name.localeCompare(b.name));
}

export function currentWallet() {
    const id = localStorage.getItem(active);
    const list = wallets();
    return list.find(item => item.id === id) || list[0];
}

function find(id) {
    const wallet = wallets().find(entry => entry.id === id);
    if (!wallet) throw new Error(tr("Wallet no longer saved. Refresh the list."));
    return wallet;
}

export function chooseWallet(id) {
    find(id);
    localStorage.setItem(active, id);
}

function cleanName(value) {
    const name = String(value || "").normalize("NFKC").trim().replace(/\s+/gu, " ");
    if (!name || name.length > 40 || /[\p{Cc}\p{Cf}]|nostr\+walletconnect:|secret=/iu.test(name))
        throw new Error(tr("Choose a wallet name of 1 to 40 characters."));
    return name;
}

export function availableName(value, list = wallets(), except) {
    const name = cleanName(value);
    if (list.some(item => item.id !== except && item.name.toLowerCase() === name.toLowerCase()))
        throw new Error(tr("That name is already in use."));
    return name;
}

export function renameWallet(id, value) {
    find(id);
    localStorage.setItem(labels + id, availableName(value, wallets(), id));
}

export function removeWallet(id, expectedName) {
    if (find(id).name !== expectedName) throw new Error(tr("Name changed. Check the wallet again."));
    localStorage.removeItem(prefix + id);
    localStorage.removeItem(labels + id);
    if (localStorage.getItem(active) === id) {
        localStorage.removeItem(active);
        const next = currentWallet();
        if (next) chooseWallet(next.id);
    }
}

function uniqueName(value, list) {
    const name = cleanName(value);
    let next = name;
    for (let n = 2; list.some(item => item.name.toLowerCase() === next.toLowerCase()); n++) {
        const suffix = " (" + n + ")";
        next = name.slice(0,40-suffix.length) + suffix;
    }
    return next;
}

function stage(writes, list, name, nwcString) {
    const id = crypto.randomUUID();
    writes.set(prefix + id, nwcString);
    writes.set(labels + id, name);
    list.push({id, name, nwcString});
    return id;
}

export function migrateWallet() {
    const raw = localStorage.getItem(legacy);
    if (!raw) return;
    const list = wallets();
    if (!list.some(item => item.nwcString === raw)) {
        const writes = new Map();
        const id = stage(writes, list, uniqueName("My wallet", list), raw);
        if (!localStorage.getItem(active)) writes.set(active, id);
        saveConnectionData(writes);
    }
    // Clear the old slot only after checking the exact credential is safely stored.
    if (localStorage.getItem(legacy) === raw && wallets().some(item => item.nwcString === raw))
        localStorage.removeItem(legacy);
}

const subscriptions = "nwc_wallet_subscriptions";
const contactKey = id => "nwc_wallet_contacts:" + id;
const swapKey = connection => "nwc_wallet_swap_history:" + connection.walletPubkey + ":" + ownerKey(connection);
const belongs = (record, connection) => record.walletPubkey === connection.walletPubkey &&
    record.ownerPubkey === ownerKey(connection);

function records(raw) {
    const value = JSON.parse(raw ?? "[]");
    if (!Array.isArray(value)) throw new Error(tr("Invalid wallet records."));
    return value;
}

// Only the three explicitly supported lists can merge with existing data.
function mergeRecords(writes, expected, key, incoming, identity, limit = Infinity) {
    if (incoming === undefined) return;
    if (!Array.isArray(incoming)) throw new Error(tr("Invalid records in backup."));
    const previous = localStorage.getItem(key);
    const list = records(writes.get(key) ?? previous);
    const ids = new Set(list.map(identity));
    let changed = false;
    for (const row of incoming) {
        const id = identity(row);
        if (!id || typeof id !== "string") throw new Error(tr("Invalid record identifier."));
        if (ids.has(id)) continue;
        if (list.length >= limit) throw new Error(tr("Local history is full. Restore on a clean device to keep both histories."));
        ids.add(id);
        list.push(row);
        changed = true;
    }
    if (changed) {
        expected.set(key, previous);
        writes.set(key, JSON.stringify(list));
    }
}

export async function collectWallets() {
    const list = wallets();
    if (!list.length) throw new Error(tr("No saved wallets."));
    const selected = currentWallet();
    const entries = [];
    const plans = records(localStorage.getItem(subscriptions));
    for (const item of list) {
        const connection = parseNwcUri(item.nwcString);
        entries.push({
            name:item.name, ...await collectBackup(item.nwcString),
            contacts:records(localStorage.getItem(contactKey(item.id))),
            swaps:records(localStorage.getItem(swapKey(connection))),
            subscriptions:plans.filter(row => belongs(row, connection))
        });
    }
    return {wallets:entries, selected:list.findIndex(item => item.id === selected.id),
        theme:localStorage.getItem("nwc_wallet_theme"), balanceHidden:localStorage.getItem("balanceHidden")};
}

export async function mergeWallets(payload, {manual=false, confirmPlan=()=>true} = {}) {
    const entries = payload.wallets || [payload];
    if (!Array.isArray(entries) || !entries.length) throw new Error(tr("Empty wallet file."));
    const list = wallets();
    const initial = list.length;
    const writes = new Map();
    const ids = [], added = [], preserved = [];
    const expected = new Map();
    for (const entry of entries) {
        const {nwcString, social} = entry;
        const connection = parseNwcUri(nwcString);
        ownerKey(connection);
        const duplicate = list.find(item => {
            if (item.nwcString === nwcString) return true;
            try {
                const prior = parseNwcUri(item.nwcString);
                return prior.walletPubkey === connection.walletPubkey && prior.secret === connection.secret &&
                    prior.relayUrl === connection.relayUrl && prior.lud16 === connection.lud16;
            } catch { return false; }
        });
        if (duplicate && manual) throw new Error(tr("Already saved as ") + duplicate.name + ".");
        const label = manual ? entry.name : entry.name || tr("Imported wallet");
        const name = duplicate?.name || (manual ? availableName(label,list) : uniqueName(label,list));
        ids.push(duplicate?.id || stage(writes,list,name,nwcString));
        if (!duplicate) added.push(name);
        mergeRecords(writes,expected,contactKey(ids.at(-1)),entry.contacts,row => row.pubkey,100);
        mergeRecords(writes,expected,swapKey(connection),entry.swaps,row => row.swapId,20);
        if (entry.subscriptions?.some(row => !belongs(row,connection) || !row.subscriptionId))
            throw new Error(tr("Subscription does not belong to this wallet."));
        mergeRecords(writes,expected,subscriptions,entry.subscriptions,
            row => JSON.stringify([row.walletPubkey,row.ownerPubkey,row.subscriptionId]));
        const socialKey = socialStorage(connection);
        const existing = writes.get(socialKey) || localStorage.getItem(socialKey);
        const conflict = social && existing && social !== existing;
        if (conflict) preserved.push(name);
        for (const [key,value] of await planRestore(conflict ? {...entry,social:null} : entry)) {
            if (writes.has(key) && writes.get(key) !== value) throw new Error(tr("Conflicting keys in backup."));
            writes.set(key,value);
        }
    }
    if (!initial) writes.set(active, Number.isInteger(payload.selected) && ids[payload.selected] || ids[0]);
    if (!initial) {
        for (const [key,value,allowed] of [["nwc_wallet_theme",payload.theme,["light","dark"]],["balanceHidden",payload.balanceHidden,["0","1"]]]) {
            if (!allowed.includes(value)) continue;
            expected.set(key,localStorage.getItem(key));
            writes.set(key,value);
        }
    }
    const result = {added, preserved, duplicates:entries.length-added.length, first:!initial};
    if (!confirmPlan(result)) return null;
    saveConnectionData(writes,expected);
    return result;
}
