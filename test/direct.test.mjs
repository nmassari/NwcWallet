import test from "node:test";
import assert from "node:assert/strict";
import {getPublicKey,generateSecretKey} from "nostr-tools/pure";
import {openMessage,prepareMessage,signedRequest} from "../js/direct-crypto.mjs";

const records = Array.from({length:4},()=>({key:generateSecretKey(),challenge:"f".repeat(64),allowPublic:false,allowPrivate:true}));
const devices = records.slice(0,3).map((r,i)=>({mine:i===0,pub:getPublicKey(r.key)}));
const thread = crypto.randomUUID();
const text = "Ciao 👋 <script> prova";
const action = prepareMessage(records[0],thread,devices,text);
const message = i => ({author:devices[0].pub,nonce:action.nonce,wrap:structuredClone(action.events[i])});

test("sender and both enabled devices get separate, verifiable Nostr envelopes",async()=>{
    assert.equal(new Set(action.events.map(e=>e.id)).size,3);
    const request = await signedRequest(records[0],action);
    assert.ok(!JSON.stringify(request).includes(text));
    records.slice(0,3).forEach((r,i)=>assert.equal(openMessage(r,thread,message(i)).content,text));
});
test("reject unrelated key, different author or thread, and altered ciphertext",()=>{
    assert.throws(()=>openMessage(records[3],thread,message(1)));
    assert.throws(()=>openMessage(records[1],thread,{...message(1),author:devices[2].pub}));
    assert.throws(()=>openMessage(records[1],crypto.randomUUID(),message(1)));
    const copy=message(1);
    copy.wrap.content+="a";
    assert.throws(()=>openMessage(records[1],thread,copy));
});
test("refuse sending when the other user has no enabled devices",()=>{
    assert.throws(()=>prepareMessage(records[0],thread,devices.slice(0,1),text));
});
