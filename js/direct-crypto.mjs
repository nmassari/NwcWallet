import { tr } from "./i18n.mjs";
import { finalizeEvent, getEventHash, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { wrapEvent, unwrapEvent } from "nostr-tools/nip59";

export async function signedRequest(record, action) {
    const payload = JSON.stringify(action);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    const digest = Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, "0")).join("");
    const { challenge, allowPublic, allowPrivate } = record;
    const createdAt = Math.floor(Date.now()/1000);
    const content = ["ecs-hype-social-v1", "https://hype.easycryptosend.it", "inbox", challenge,
        +allowPublic, +allowPrivate, digest].join("|");
    const e = finalizeEvent({kind:24242, created_at:createdAt, tags:[], content}, new Uint8Array(record.key));
    return {payload, proof:{action:"inbox", challenge, allowPublic, allowPrivate, createdAt, publicKey:e.pubkey, signature:e.sig}};
}

export function prepareMessage(record, thread, devices, text) {
    const key = new Uint8Array(record.key);
    if (!devices.some(d => !d.mine) || !devices.some(d => d.mine && d.pub === getPublicKey(key)))
        throw new Error(tr("No available device. Refresh the conversation."));
    if (!text.trim() || text.length > 500) throw new Error(tr("Enter up to 500 characters."));
    const nonce = crypto.randomUUID();
    const tags = devices.map(d => ["p", d.pub]);
    tags.push(["hype", thread.toLowerCase(), nonce]);
    const rumor = {kind:14, content:text, tags, created_at:Math.floor(Date.now()/1000)};
    const events = devices.map(d => wrapEvent(rumor, key, d.pub));
    return {op:"send", nonce, thread, events};
}

export function openMessage(record, thread, message) {
    const key = new Uint8Array(record.key);
    const pub = getPublicKey(key);
    const wrap = message.wrap;
    if (wrap.kind !== 1059 || wrap.tags[0]?.[0] !== "p" || wrap.tags[0][1] !== pub || !verifyEvent(wrap))
        throw new Error(tr("Invalid envelope"));
    const rumor = unwrapEvent(wrap, key);
    if (rumor.kind !== 14 || rumor.id !== getEventHash(rumor) || rumor.pubkey !== message.author ||
        typeof rumor.content !== "string" || rumor.content.length > 500 ||
        !rumor.tags.some(t => t[0] === "p" && t[1] === pub) ||
        !rumor.tags.some(t => t[0] === "hype" && t[1] === thread.toLowerCase() && t[2] === message.nonce.toLowerCase()))
        throw new Error(tr("Invalid message"));
    return rumor;
}
