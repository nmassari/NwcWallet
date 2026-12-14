import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNwcUri, buildNwcUri, generateNwcClientIdentity } from "nwckit";
import { collectBackup, planRestore, rememberGrant, saveConnectionData, socialStorage, encryptionKey,
    encryptConnectionBackup, decryptConnectionBackup, base64UrlToBytes, bytesToBase64Url } from "../js/backup.mjs";

const uri = () => buildNwcUri({walletPubkey:"1".repeat(64), secret:generateNwcClientIdentity().secret, relayUrl:"wss://example.test"});
const password = "test only password";
const encoder = new TextEncoder();
class Storage {
    getItem(id) { return this[id] ?? null; }
    setItem(id,value) { this[id] = value; }
    removeItem(id) { delete this[id]; }
}
test("v2 round trip isolates owners and protects local Social and subscription keys", async () => {
    globalThis.localStorage = new Storage();
    const main = uri(), grant = uri(), connection = parseNwcUri(main);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const record = {challenge:"a".repeat(64),key:Array(32).fill(5)};
    const data = await crypto.subtle.encrypt({name:"AES-GCM",iv},await encryptionKey(connection),encoder.encode(JSON.stringify(record)));
    const sealed = JSON.stringify({iv:[...iv],data:[...new Uint8Array(data)]});
    const id = socialStorage(connection);
    localStorage.setItem(id, sealed);
    await rememberGrant(connection,grant);
    await rememberGrant(parseNwcUri(uri()),uri());
    assert.ok(!JSON.stringify(localStorage).includes(parseNwcUri(grant).secret));
    const payload = await collectBackup(main);
    assert.equal(payload.grants.length,1);
    const file = await encryptConnectionBackup(payload,password);
    assert.ok(!JSON.stringify(file).includes(connection.secret));
    await assert.rejects(decryptConnectionBackup(file,"wrong"));
    globalThis.localStorage = new Storage();
    const restored = await decryptConnectionBackup(file,password);
    const writes = await planRestore(restored);
    assert.equal(writes.size,2);
    saveConnectionData(writes);
    assert.deepEqual(await collectBackup(main),payload);
    await assert.rejects(planRestore({...restored,nwcString:uri()}));
    localStorage.setItem(id,"other");
    await assert.rejects(planRestore(restored),/different Social/);
    assert.equal(localStorage.getItem(id),"other");
    file.cipher.data = (file.cipher.data.startsWith("A") ? "B" : "A") + file.cipher.data.slice(1);
    await assert.rejects(decryptConnectionBackup(file,password));
});
test("v1 encrypted wallet files remain readable",async () => {
    const raw = uri();
    const file = await encryptConnectionBackup({},password);
    file.version = 1;
    const material = await crypto.subtle.importKey("raw",encoder.encode(password),"PBKDF2",false,["deriveKey"]);
    const key = await crypto.subtle.deriveKey({name:"PBKDF2",salt:base64UrlToBytes(file.kdf.salt),hash:"SHA-256",iterations:310000},material,{name:"AES-GCM",length:256},false,["encrypt"]);
    file.cipher.data = bytesToBase64Url(await crypto.subtle.encrypt({name:"AES-GCM",iv:base64UrlToBytes(file.cipher.iv)},key,encoder.encode(raw)));
    assert.deepEqual(await decryptConnectionBackup(file,password),{nwcString:raw});
});
test("restore rolls back writes on storage failure",() => {
    globalThis.localStorage = new Storage();
    localStorage.setItem("main","previous");
    assert.throws(()=>saveConnectionData(new Map([["key","value"],["main","next"]])),/Local data changed/);
    assert.equal(localStorage.getItem("main"),"previous");
    assert.equal(localStorage.getItem("key"),null);
});
