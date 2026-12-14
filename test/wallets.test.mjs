import test from "node:test";
import assert from "node:assert/strict";
import { buildNwcUri, generateNwcClientIdentity, parseNwcUri } from "nwckit";
import { chooseWallet, collectWallets, currentWallet, mergeWallets, migrateWallet, removeWallet, renameWallet, wallets } from "../js/wallets.mjs";
import { encryptConnectionBackup, decryptConnectionBackup, rememberGrant, encryptionKey, socialStorage } from "../js/backup.mjs";

class Storage {
    getItem(key) { return this[key] ?? null; }
    setItem(key, value) { this[key] = String(value); }
    removeItem(key) { delete this[key]; }
}
function fresh() { globalThis.localStorage = new Storage(); }
const uri = () => buildNwcUri({walletPubkey:"1".repeat(64), secret:generateNwcClientIdentity().secret, relayUrl:"wss://example.test"});
const legacy = "nwc_wallet_connection";
const pin = "wallet unit testing";
test("migrate once, add, rename and switch without changing either credential",async () => {
    fresh();
    const pc=uri(), phone=uri();
    localStorage.setItem(legacy,pc);
    migrateWallet();
    migrateWallet();
    const original=currentWallet();
    assert.equal(original.nwcString,pc);
    assert.equal(wallets().length,1);
    renameWallet(original.id,"Office");
    await mergeWallets({name:"Phone",nwcString:phone},{manual:true});
    const second=wallets().find(w=>w.name==="Phone");
    assert.equal(currentWallet().id,original.id);
    assert.throws(()=>renameWallet(second.id," OFFICE "));
    assert.throws(()=>removeWallet(original.id,"wrong"));
    await assert.rejects(mergeWallets({name:"Other",nwcString:pc},{manual:true}));
    await assert.rejects(mergeWallets({name:"",nwcString:uri()},{manual:true}));
    chooseWallet(second.id);
    assert.equal(currentWallet().nwcString,phone);
    chooseWallet(original.id);
    assert.equal(currentWallet().nwcString,pc);
    removeWallet(second.id,"Phone");
    assert.deepEqual(wallets(),[{...original,name:"Office"}]);
});
test("backup from phone merges into PC and all keys round trip on a clean device",async () => {
    fresh();
    const phone=uri(), pc=uri(), connection=parseNwcUri(phone);
    await mergeWallets({name:"My wallet",nwcString:phone});
    await rememberGrant(connection,uri());
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const data=await crypto.subtle.encrypt({name:"AES-GCM",iv},await encryptionKey(connection),
        new TextEncoder().encode(JSON.stringify({challenge:"a".repeat(64),key:Array(32).fill(5)})));
    const social=JSON.stringify({iv:[...iv],data:[...new Uint8Array(data)]});
    localStorage.setItem(socialStorage(connection),social);
    const file=await encryptConnectionBackup(await collectWallets(),pin);
    assert.equal(file.version,3);
    assert.ok(!JSON.stringify(file).includes("My wallet"));
    fresh();
    localStorage.setItem(legacy,pc);
    migrateWallet();
    const incoming=await decryptConnectionBackup(file,pin);
    await mergeWallets(incoming,{confirmPlan:()=>false});
    assert.equal(wallets().length,1);
    await mergeWallets(incoming);
    await mergeWallets(incoming);
    assert.equal(wallets().length,2);
    assert.equal(currentWallet().nwcString,pc);
    assert.equal(wallets().find(w=>w.nwcString===phone).name,"My wallet (2)");
    assert.equal(localStorage.getItem(socialStorage(connection)),social);
    chooseWallet(wallets().find(w=>w.nwcString===phone).id);
    const combined=await collectWallets();
    assert.equal(combined.wallets.find(w=>w.nwcString===phone).grants.length,1);
    const exported=await encryptConnectionBackup(combined,pin);
    fresh();
    await mergeWallets(await decryptConnectionBackup(exported,pin));
    assert.deepEqual(await collectWallets(),combined);
    assert.equal(currentWallet().nwcString,phone);
    assert.deepEqual((await mergeWallets(incoming)).added,[]);
});
test("failed migration, invalid batch and full storage preserve existing credentials",async () => {
    fresh();
    const pc=uri();
    localStorage.setItem(legacy,pc);
    const full=function(k,v){if(k.startsWith("wallet-v1:name:")) throw Error("full"); this[k]=v;};
    localStorage.setItem=full;
    assert.throws(migrateWallet,/full/);
    assert.equal(localStorage.getItem(legacy),pc);
    assert.equal(wallets().length,0);
    delete localStorage.setItem;
    migrateWallet();
    await assert.rejects(mergeWallets({wallets:[{nwcString:uri()},{nwcString:"bad"}]}));
    localStorage.setItem=full;
    await assert.rejects(mergeWallets({nwcString:uri()}),/full/);
    assert.equal(wallets().length,1);
    assert.equal(currentWallet().nwcString,pc);
});

test("two-wallet restore rebinds contacts, swaps, plans and settings, with no device unlock or unrelated data",async () => {
    fresh();
    const {ownerKey} = await import("../js/backup.mjs");
    await mergeWallets({wallets:[{name:"A",nwcString:uri()},{name:"B",nwcString:uri()}]});
    const plans=[];
    for (const {id,name,nwcString} of wallets()) {
        const c=parseNwcUri(nwcString);
        localStorage.setItem("nwc_wallet_contacts:"+id,JSON.stringify([{pubkey:name,displayName:name}]));
        localStorage.setItem("nwc_wallet_swap_history:"+c.walletPubkey+":"+ownerKey(c),JSON.stringify([{swapId:name}]));
        plans.push({ownerPubkey:ownerKey(c),walletPubkey:c.walletPubkey,subscriptionId:"same-plan",description:name});
    }
    localStorage.setItem("nwc_wallet_subscriptions",JSON.stringify([...plans,{ownerPubkey:"other",subscriptionId:"foreign"}]));
    localStorage.setItem("balanceHidden","1");
    localStorage.setItem("nwc_wallet_theme","light");
    localStorage.setItem("nwc_wallet_device_unlock_credential","device-only");
    const payload=await collectWallets();
    const encrypted=await encryptConnectionBackup(payload,pin);
    fresh();
    localStorage.setItem("nwc_wallet_theme","dark");
    const data=await decryptConnectionBackup(encrypted,pin);
    await mergeWallets(data);
    await mergeWallets(data);
    assert.deepEqual(await collectWallets(),payload);
    assert.equal(localStorage.getItem("nwc_wallet_device_unlock_credential"),null);
    assert.equal(localStorage.getItem("balanceHidden"),"1");
    assert.equal(localStorage.getItem("nwc_wallet_theme"),"light");
    assert.deepEqual(JSON.parse(localStorage.getItem("nwc_wallet_subscriptions")),plans);
    for(const {id,name} of wallets()) assert.equal(JSON.parse(localStorage.getItem("nwc_wallet_contacts:"+id))[0].displayName,name);
    data.wallets[0].subscriptions[0].ownerPubkey="other";
    await assert.rejects(mergeWallets(data),/does not belong/);
});

test("an interrupted import rolls back changed lists as well as added credentials", async () => {
    fresh();
    const raw=uri();
    await mergeWallets({name:"Main",nwcString:raw});
    const key="nwc_wallet_contacts:"+currentWallet().id;
    const old=JSON.stringify([{pubkey:"keep"}]);
    localStorage.setItem(key,old);
    localStorage.setItem=function(name,value) {
        if (name.startsWith("wallet-v1:name:")) throw Error("full");
        this[name]=value;
    };
    await assert.rejects(mergeWallets({wallets:[
        {nwcString:raw,contacts:[{pubkey:"new"}]},
        {nwcString:uri(),name:"Other"}
    ]}),/full/);
    assert.equal(localStorage.getItem(key),old);
    assert.equal(wallets().length,1);
    assert.equal(currentWallet().nwcString,raw);
});
