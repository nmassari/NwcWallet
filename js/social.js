import { tr } from "./i18n.mjs";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { encryptionKey, socialStorage } from "./backup.mjs";
import { inbox } from "./direct.js";

const endpoint = "https://hype.easycryptosend.it/api/social/proof";
const field = id => document.getElementById("social" + id);
const encoder = new TextEncoder();
const show = text => { field("Status").textContent = text; };
let session;

let homeRevision = 0;
let homeTimer;

async function save(ctx, record) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await ctx.key, encoder.encode(JSON.stringify(record)));
    if (ctx !== session || localStorage.getItem(ctx.storage)) throw new Error(tr("Pairing changed. Check status again."));
    localStorage.setItem(ctx.storage, JSON.stringify({ iv: [...iv], data: [...new Uint8Array(data)] }));
}

async function read(ctx) {
    const raw = localStorage.getItem(ctx.storage);
    if (!raw) return null;
    const { iv, data } = JSON.parse(raw);
    const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(iv) }, await ctx.key, new Uint8Array(data));
    return JSON.parse(new TextDecoder().decode(bytes));
}

function proof(record, action) {
    const { challenge, allowPublic, allowPrivate } = record;
    const createdAt = Math.floor(Date.now() / 1000);
    const event = finalizeEvent({
        kind: 24242, tags: [], created_at: createdAt,
        content: `ecs-hype-social-v1|https://hype.easycryptosend.it|${action}|${challenge}|${+allowPublic}|${+allowPrivate}`
    }, new Uint8Array(record.key));
    return {
        code: event.sig.slice(0, 8).toUpperCase(),
        body: { challenge, allowPublic, allowPrivate, createdAt, action, publicKey: event.pubkey, signature: event.sig }
    };
}

async function send(body) {
    const response = await fetch(endpoint, {
        method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(12000),
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    if (response.status === 429) throw new Error(tr("Too many requests. Wait a minute before checking again."));
    if (response.status >= 500) throw new Error(tr("Hype is temporarily unavailable."));
    if (!response.ok) throw new Error(response.status === 409
        ? tr("Request expired or already used. Check status and generate a new QR if needed.")
        : tr("Hype could not verify this request. Check the device clock and try again."));
    return response.json();
}

function display(record, state, deviceName, publicKey) {
    inbox.close();
    session?.onState?.(state || "absent");
    if (state === "linked" && session?.messages) inbox.start(record);
    field("Inbox").hidden = state !== "linked";
    field("Key").textContent = publicKey || "";
    field("Revoke").textContent = state === "absent" ? tr("Remove inactive key") : tr("Revoke");
    field("Activate").hidden = state !== "linked";
    field("Setup").hidden = !!record;
    field("Revoke").hidden = !record;
    if (!record) {
        show(tr("To add this device, create a new QR in Hype → Profile → Hype Social."));
        return;
    }
    const scopes = [record.allowPublic && tr("Public chat"), record.allowPrivate && tr("Private messages")].filter(Boolean);
    show(state === "linked" ? tr("Linked · {} · {}", deviceName || "NwcWallet", scopes.join(" · "))
        : tr("Enter {} in your Hype profile, then check status here.", record.code));
}

async function run(action) {
    const ctx = session;
    if (!ctx || ctx.busy) return;
    ctx.busy = true;
    field("Approve").disabled = field("Revoke").disabled = field("Activate").disabled = true;
    try {
        const original = localStorage.getItem(ctx.storage);
        const record = await read(ctx);
        if (ctx !== session) return;
        if (original !== localStorage.getItem(ctx.storage)) throw new Error(tr("Pairing changed. Check status again."));
        if (action === "link" && !record) {
            const match = /^ecs-hype-social:v1:([a-f0-9]{64})$/.exec(field("Request").value.trim());
            if (!match) return show(tr("Scan or paste a valid Hype Social pairing request."));
            const allowPublic = field("Public").checked;
            const allowPrivate = field("Private").checked;
            if (!allowPublic && !allowPrivate) return show(tr("Select at least one chat permission."));
            const next = { challenge: match[1], allowPublic, allowPrivate, key: [...generateSecretKey()] };
            const signed = proof(next, "link");
            next.code = signed.code;
            await save(ctx, next);
            if (ctx !== session) return;
            field("Setup").hidden = true;
            await send(signed.body);
            if (ctx === session) display(next, "pending");
            return;
        }
        if (!record) return display(null);
        if (action === "activate") {
            const signed = proof(record, "activate");
            await send(signed.body);
            if (ctx === session) show(tr("Enter {} in Hype → Hype Social → Usa qui within 5 minutes. This moves the chat permissions to that browser.", signed.code));
            return;
        }
        if (action === "revoke" && !confirm(tr("Revoke this Social identity and remove its key? Copies of this identity on other devices will also lose access."))) return;
        if (action === "revoke" && ctx.absent === original) {
            localStorage.removeItem(ctx.storage);
            ctx.absent = false;
            display(null);
            return;
        }
        const result = await send(proof(record, action === "revoke" ? "revoke" : "status").body);
        if (ctx !== session) return;
        if (original !== localStorage.getItem(ctx.storage)) throw new Error(tr("Pairing changed. Check status again."));
        ctx.absent = result.state === "absent" ? original : null;
        if (ctx.absent) {
            display(record, "absent");
            show(tr("This key is no longer linked. Remove the inactive key before pairing again."));
        } else if (action === "revoke" && result.success) {
            localStorage.removeItem(ctx.storage);
            field("Request").value = "";
            display(null);
        } else {
            display({...record, allowPrivate:result.allowPrivate, allowPublic:result.allowPublic}, result.state, result.deviceName, result.publicKey);
        }
    } catch (error) {
        if (ctx === session) {
            ctx.onState?.("offline");
            const offline = error.name === "TimeoutError" || error instanceof TypeError;
            show((offline ? tr("No confirmation from Hype. Check your connection.") : error.message) +
                tr(" Use Check status before trying again."));
        }
    } finally {
        ctx.busy = false;
        if (ctx === session) field("Approve").disabled = field("Revoke").disabled = field("Activate").disabled = false;
    }
}

export const socialPanel = {
    stopHome() {
        homeRevision++;
        clearTimeout(homeTimer);
        document.getElementById("chatShortcut").hidden = true;
        document.getElementById("chatCount").hidden = true;
    },
    async checkHome(connection) {
        this.stopHome();
        if (!connection?.secret) return;
        const revision = homeRevision;
        const storage = socialStorage(connection);
        if (!localStorage.getItem(storage)) return;
        const icon = document.getElementById("chatShortcut");
        const badge = document.getElementById("chatCount");
        const update = async () => {
            if (revision !== homeRevision) return;
            try {
                if (document.hidden) return;
                const record = await read({storage, key: encryptionKey(connection)});
                if (revision !== homeRevision || !record) {
                    if (revision === homeRevision) this.stopHome();
                    return;
                }
                const result = await send(proof(record, "status").body);
                if (revision !== homeRevision) return;
                if (result.state !== "linked") return this.stopHome();
                icon.hidden = false;
                const count = result.allowPrivate ? await inbox.unread({...record, allowPublic:result.allowPublic, allowPrivate:true}) : 0;
                if (revision !== homeRevision) return;
                badge.hidden = !count;
                badge.textContent = count > 99 ? "99+" : String(count);
            } catch {
                if (revision === homeRevision) badge.hidden = true;
            } finally {
                if (revision === homeRevision) homeTimer = setTimeout(update, 60000);
            }
        };
        await update();
    },
    open(connection, owner, messages, onState) {
        this.close();
        if (!connection?.secret || !owner) return show(tr("Reconnect your wallet first."));
        session = { storage: socialStorage(connection), key: encryptionKey(connection), messages, onState };
        run("status");
    },
    close() {
        inbox.close();
        session = null;
        field("Key").textContent = "";
        field("Inbox").hidden = true;
        field("Setup").hidden = field("Revoke").hidden = field("Activate").hidden = true;
        field("Request").value = "";
        field("Public").checked = true;
        field("Private").checked = false;
        show("");
    }
};

field("Approve").onclick = () => run("link");
field("Activate").onclick = () => run("activate");
field("Check").onclick = () => run("status");
field("Revoke").onclick = () => run("revoke");
