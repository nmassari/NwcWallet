import { tr } from "./i18n.mjs";
import { verifyEvent } from "nostr-tools/pure";

export const endpoint = "wss://relay.easycryptosend.it/api/relay/direct";

// One short-lived capability per batch. No social secret or wallet connection leaves the client.
export function exchange(ticket, events, ids, signal) {
    return new Promise((resolve, reject) => {
        if (!ticket || signal.aborted) return reject(new Error(tr("Missing or expired relay permission.")));
        const ws = new WebSocket(endpoint);
        const waiting = new Set(ids);
        const received = new Map();
        const abort = () => finish();
        const timer = setTimeout(abort, 18000);
        const finish = value => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            ws.onerror = ws.onclose = ws.onmessage = ws.onopen = null;
            ws.close();
            if (value) resolve(value);
            else reject(new Error(tr("Private relay unavailable. Refresh before retrying.")));
        };
        signal.addEventListener("abort",abort,{once:true});
        const send = (...frame) => ws.send(JSON.stringify(frame));
        ws.onopen = () => send("HYPE",ticket.body,ticket.signature);
        ws.onerror = ws.onclose = abort;
        let ready = false;
        ws.onmessage = ({data}) => {
            try {
                const [type, arg, value] = JSON.parse(data);
                if (!ready && type === "READY") {
                    ready = true;
                    if (events) for (const event of events) send("EVENT",event);
                    else send("REQ","inbox",{ids,kinds:[1059]});
                    return;
                }
                if (!ready) return abort();
                if (events) {
                    if (type === "OK" && value === true && waiting.delete(arg)) return;
                    if (type === "STORED" && !waiting.size && typeof arg === "string") return finish(arg);
                } else if (arg === "inbox") {
                    if (type === "EVENT" && waiting.delete(value.id) && verifyEvent(value)) {
                        received.set(value.id,value);
                        return;
                    }
                    if (type === "EOSE") return finish(received);
                }
                abort();
            } catch { abort(); }
        };
    });
}

export async function publish(ctx, call, action) {
    const {events,thread,nonce} = action;
    const refs = Object.fromEntries(events.map(e=>[e.tags[0][1],e.id]));
    const manifest = {thread,nonce,refs};
    const grant = await call(ctx,{op:"reserve",...manifest});
    const receipt = await exchange(grant.ticket,events,Object.values(refs),ctx.stop.signal);
    // Retry only the idempotent receipt, never create a second message on a lost response.
    const commit = {op:"commit",...manifest,expires:grant.expires,receipt};
    try { await call(ctx,commit); }
    catch (error) {
        if (ctx.stop.signal.aborted || !(error instanceof TypeError || error.name==="TimeoutError")) throw error;
        await call(ctx,commit);
    }
}

export async function fetchCopies(ctx, data) {
    const needed = data.messages.filter(m=>m.eventId && !ctx.cache.has(m.id));
    if (!needed.length) return;
    let received;
    try { received = await exchange(data.ticket,null,needed.map(m=>m.eventId),ctx.stop.signal); }
    catch (error) {
        if (ctx.stop.signal.aborted) throw error;
        received = new Map();
    }
    for (const m of needed) m.wrap = received.get(m.eventId);
}
