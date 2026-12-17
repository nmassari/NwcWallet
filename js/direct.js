import { tr, locale } from "./i18n.mjs";
import { signedRequest, prepareMessage, openMessage } from "./direct-crypto.mjs";
import { publish, fetchCopies } from "./direct-relay.mjs";

const ui = key => document.getElementById("dm" + key);
const line = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
};
let current;

async function call(ctx, action) {
    const request = await signedRequest(ctx.record, {nonce:crypto.randomUUID(), ...action});
    const response = await fetch("https://hype.easycryptosend.it/api/social/inbox", {
        method:"POST", credentials:"omit", cache:"no-store", redirect:"error",
        signal:AbortSignal.any([ctx.stop.signal, AbortSignal.timeout(12000)]),
        headers:{"Content-Type":"application/json"}, body:JSON.stringify(request)
    });
    if (response.status === 429) throw new Error(tr("Too many requests. Wait a minute before refreshing."));
    if (response.status === 409) throw new Error(action.op === "invite"
        ? tr("Invitation unavailable. Check the nickname, existing requests and both users’ private chat settings.")
        : tr("Access or devices changed, or a limit was reached. Refresh before trying again."));
    if (!response.ok) throw new Error(tr("Inbox unavailable. Check your connection and device time."));
    const result = await response.json();
    if (ctx !== current && !ctx.preview) throw new Error(tr("Session closed."));
    return result;
}

async function run(task, background = false) {
    const ctx = current;
    if (!ctx) return;
    if (ctx.busy) {
        if (ctx.background && !background) ctx.queued ??= task;
        return;
    }
    ctx.background = background;
    ctx.busy = true;
    clearTimeout(ctx.timer);
    if (!background) ui("Status").textContent = tr("Updating…");
    try {
        if (!background || !document.hidden) {
            await task(ctx);
            if (ctx === current) {
                ctx.failures = 0;
                if (!background || ctx.offline) ui("Status").textContent = "";
                ctx.offline = false;
            }
        }
    } catch (error) {
        if (ctx === current) {
            ctx.failures++;
            ctx.offline = true;
            ui("Status").textContent = error instanceof TypeError || error.name === "TimeoutError"
                ? tr("No confirmation. Refresh before retrying.") : error.message;
        }
    } finally {
        ctx.busy = false;
        if (ctx === current && ctx.queued) {
            const queued = ctx.queued;
            ctx.queued = null;
            return run(queued);
        }
        if (ctx === current && ctx.record.allowPrivate) {
            const delay = Math.min(90000, (ctx.room ? 8000 : 20000) * 2 ** ctx.failures);
            ctx.timer = setTimeout(() => run(refresh, true), delay);
        }
    }
}

function showThreads(ctx, result) {
    result.threads ??= [];
    ui("Home").hidden = false;
    ui("Room").hidden = ui("Enable").hidden = true;
    ui("Title").textContent = tr("Inbox · ") + result.nick;
    const list = ui("Threads");
    const snapshot = JSON.stringify(result.threads);
    if (snapshot === ctx.snapshot) return;
    ctx.snapshot = snapshot;
    list.replaceChildren();
    if (!result.threads.length) list.append(line("p", tr("No conversations yet. Send your first invitation.")));
    for (const item of result.threads) {
        const card = document.createElement("article");
        const title = item.nick + (item.unread ? " · " + item.unread + tr(" unread") : "");
        const actions = document.createElement("details");
        actions.append(line("summary", tr("Contact options")));
        if (item.state !== "active") card.append(line("strong", title));
        const button = (label, op) => {
            const b = line("button", label);
            b.type = "button";
            b.className = "secondary-button";
            if (op === "open") {
                b.className = "dm-open";
                b.replaceChildren(line("strong", title), line("span", tr("Open chat →")));
            }
            b.onclick = () => run(async session => {
                if (op === "open") {
                    session.room = item;
                    session.read = 0;
                    session.devices = [];
                    session.cache.clear();
                    ui("Home").hidden = true;
                    ui("Room").hidden = false;
                    ui("Peer").textContent = item.nick;
                    ui("History").replaceChildren();
                    ui("Keys").replaceChildren();
                    ui("Text").value = "";
                    ui("Room").scrollIntoView({block:"start"});
                    return refresh(session);
                }
                const prompts = {
                    report:tr("Report this contact and block them? Only account and conversation metadata will be shared."),
                    block:tr("Block this contact? This ends the conversation permanently."),
                    reject:tr("Decline permanently? This contact cannot invite you again.")
                };
                if (prompts[op] && !confirm(prompts[op])) return;
                await call(session, {op,thread:item.id});
                await refresh(session);
            });
            (op === "block" || op === "report" ? actions : card).append(b);
        };
        if (item.state === "active") button(tr("Open"), "open");
        else if (item.incoming) { button(tr("Accept"),"accept"); button(tr("Decline"),"reject"); }
        else card.append(line("small",tr("Invitation sent")));
        button(tr("Block"),"block");
        button(tr("Report"),"report");
        card.append(actions);
        list.append(card);
    }
}

async function refresh(ctx) {
    if (!ctx.room) return showThreads(ctx, await call(ctx, {op:"list"}));
    const thread = ctx.room.id;
    const data = await call(ctx, {op:"open",thread,latest:ctx.last || 0,read:document.hasFocus() ? ctx.read : 0});
    data.messages ??= [];
    const fingerprint = JSON.stringify(data.devices);
    if (ctx.keys !== fingerprint) {
        if (ctx.devices.length) ctx.changed = true;
        ctx.keys = fingerprint;
        ui("Keys").replaceChildren(...data.devices.map(d => line("p", (d.mine ? tr("You") : ctx.room.nick) + " · " + d.pub)));
    }
    ctx.devices = data.devices;
    const history = ui("History");
    if (!data.messages.length && history.childNodes.length) return;
    await fetchCopies(ctx,data);
    if (ctx !== current) return;
    ctx.last = data.messages[0]?.id;
    const next = new Map();
    const nodes = [];
    let missing = false;
    for (const item of data.messages.reverse()) {
        if (!item.wrap && !ctx.cache.has(item.id)) {
            missing = true;
            nodes.push(line("p",tr("Waiting for the private relay…")));
            continue;
        }
        try {
            const rumor = ctx.cache.get(item.id) ?? openMessage(ctx.record,thread,item);
            next.set(item.id,rumor);
            const bubble = line("article","");
            if (item.mine) bubble.className = "mine";
            bubble.append(line("small",(item.mine ? tr("You") : ctx.room.nick) + " · " +
                new Date(rumor.created_at*1000).toLocaleString(locale)),line("div",rumor.content));
            nodes.push(bubble);
            if (!missing && !item.mine) ctx.read = item.id;
        } catch { nodes.push(line("p",tr("Message could not be verified."))); }
    }
    ctx.cache = next;
    history.replaceChildren(...(nodes.length ? nodes : [line("p",tr("No messages for this device yet."))]));
    history.scrollTop = history.scrollHeight;
    if (missing) {
        ctx.last = 0;
        throw new Error(tr("Some messages are unavailable. Reconnecting to the private relay…"));
    }
}

ui("Back").onclick = () => {
    if (!current) return;
    const record = current.record;
    inbox.close();
    inbox.start(record);
};
ui("Refresh").onclick = () => run(refresh);
ui("Enable").onclick = () => run(async ctx => {
    if (!confirm(tr("Allow private Hype invitations and encrypted messages on this device? Revoke this device to remove access."))) return;
    const result = await call(ctx,{op:"enable"});
    ctx.record.allowPrivate = true;
    ui("Refresh").hidden = false;
    showThreads(ctx,result);
    document.getElementById("socialStatus").textContent = tr("Linked · Private messages enabled");
});
ui("Invite").onsubmit = event => {
    event.preventDefault();
    const nick = ui("Nick").value.trim();
    if (nick && confirm(tr("Invite ") + nick + tr(" to a private conversation?"))) run(async ctx => {
        showThreads(ctx,await call(ctx,{op:"invite",nick}));
        ui("Nick").value = "";
    });
};
ui("Send").onsubmit = event => {
    event.preventDefault();
    run(async ctx => {
        const text = ui("Text").value.trim();
        if (!text || !ctx.room) return;
        if (ctx.changed && !confirm(tr("Device keys have changed. Check them with your contact. Send to the updated devices?"))) return;
        const action = prepareMessage(ctx.record,ctx.room.id,ctx.devices,text);
        await publish(ctx,call,action);
        if (ctx !== current) return;
        ctx.changed = false;
        if (ui("Text").value.trim() === text) ui("Text").value = "";
        await refresh(ctx);
    });
};

export const inbox = {
    async unread(record) {
        const result = await call({record, preview:true, stop:new AbortController()}, {op:"list"});
        return (result.threads || []).reduce((total, item) => total + (Number(item.unread) || 0), 0);
    },
    start(record) {
        current = {record,stop:new AbortController(),cache:new Map(),failures:0};
        ui("").hidden = false;
        ui("Enable").hidden = record.allowPrivate;
        ui("Refresh").hidden = false;
        if (record.allowPrivate) run(refresh);
        else ui("Refresh").hidden = true;
    },
    close() {
        current?.stop.abort();
        clearTimeout(current?.timer);
        current = null;
        ui("").hidden = ui("Home").hidden = ui("Room").hidden = true;
        for (const id of ["Status","Threads","History","Peer","Keys"]) ui(id).replaceChildren();
        ui("Nick").value = ui("Text").value = "";
        ui("Title").textContent = tr("Private messages");
    }
};
