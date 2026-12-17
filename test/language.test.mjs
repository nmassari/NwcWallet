import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { preferredLanguage } from "../js/i18n.mjs";
import { italian } from "../js/it.mjs";

test("Italian browsers default to Italian and other browsers to English", () => {
    for (const tag of ["it", "it-IT", "it-CH", "IT-it"]) assert.equal(preferredLanguage(null, tag), "it");
    for (const tag of ["en-IT", "fr", "itx", "", undefined]) assert.equal(preferredLanguage(null, tag), "en");
});

test("explicit preferences override the browser and invalid choices are ignored", () => {
    assert.equal(preferredLanguage("it", "en-US"), "it");
    assert.equal(preferredLanguage("en", "it-IT"), "en");
    assert.equal(preferredLanguage("de", "it-IT"), "it");
});

test("translated messages preserve variables and every literal translation call has an entry", () => {
    for (const [source, target] of Object.entries(italian)) {
        assert.ok(target.trim(), source);
        assert.equal(target.split("{}").length, source.split("{}").length, source);
    }
    const root = new URL("../js/", import.meta.url);
    for (const name of readdirSync(root).filter(name => /\.m?js$/.test(name))) {
        const code = readFileSync(new URL(name, root), "utf8");
        for (const match of code.matchAll(/\btr\(("(?:[^"\\]|\\.)*")/g)) {
            const key = JSON.parse(match[1]);
            assert.ok(Object.hasOwn(italian, key), name + " " + key);
        }
    }
});
