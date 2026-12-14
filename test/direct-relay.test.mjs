import test from "node:test";
import assert from "node:assert/strict";
import {publish,fetchCopies} from "../js/direct-relay.mjs";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {prepareMessage} from "../js/direct-crypto.mjs";

const a=generateSecretKey(), b=generateSecretKey();
const action=prepareMessage({key:a},crypto.randomUUID(),[
    {pub:getPublicKey(a),mine:true},{pub:getPublicKey(b),mine:false}
],"test");
const ticket={body:"test",signature:"test"};
const ctx={stop:new AbortController(),cache:new Map()};

function fakeRelay(t,handler) {
    t.mock.method(globalThis,"WebSocket",function(){
        const socket={
            send(frame){ handler(JSON.parse(frame),(...args)=>queueMicrotask(()=>socket.onmessage?.({data:JSON.stringify(args)}))); },
            close(){}
        };
        queueMicrotask(()=>socket.onopen());
        return socket;
    });
}

test("lost Hype acknowledgement retries only the same receipt, never the events",async t=>{
    let sent=0, commits=0;
    fakeRelay(t,([type,event],respond)=>{
        if(type==="HYPE")respond("READY");
        if(type==="EVENT"){
            respond("OK",event.id,true,"");
            if(++sent===2)respond("STORED","signature");
        }
    });
    await publish(ctx,async (_,request)=>{
        assert.ok(!JSON.stringify(request).includes("content"));
        if(request.op==="reserve")return {ticket,expires:100};
        assert.equal(request.nonce,action.nonce);
        assert.equal(request.receipt,"signature");
        if(++commits===1)throw new TypeError("response lost");
    },action);
    assert.equal(commits,2);
    assert.equal(sent,2);
});

test("incomplete relay batch cannot be committed",async t=>{
    fakeRelay(t,([type],respond)=>respond(type==="HYPE"?"READY":"STORED","bad"));
    const calls=[];
    await assert.rejects(publish(ctx,async (_,req)=>{calls.push(req.op);return {ticket};},action));
    assert.deepEqual(calls,["reserve"]);
});

test("partial history preserves the available event and never substitutes another",async t=>{
    fakeRelay(t,([type],respond)=>{
        if(type==="HYPE")respond("READY");
        else {respond("EVENT","inbox",action.events[0]);respond("EOSE","inbox");}
    });
    const data={ticket,messages:action.events.map((e,i)=>({id:i,eventId:e.id}))};
    await fetchCopies(ctx,data);
    assert.equal(data.messages[0].wrap.id,action.events[0].id);
    assert.equal(data.messages[1].wrap,undefined);
});
