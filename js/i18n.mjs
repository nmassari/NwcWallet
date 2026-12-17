import { italian } from "./it.mjs";

const key = "nwc_wallet_language";
export function preferredLanguage(saved, browser) {
    if (saved === "it" || saved === "en") return saved;
    return /^it(?:[-_]|$)/i.test(browser || "") ? "it" : "en";
}

function initialLanguage() {
    if (typeof window === "undefined") return "en";
    let saved;
    try { saved = window.localStorage.getItem(key); } catch { /* Browser preference still works. */ }
    return preferredLanguage(saved, navigator.language || navigator.languages?.[0]);
}

let language = initialLanguage();
export let locale = language === "it" ? "it-IT" : "en-US";

export function tr(source, ...values) {
    const message = language === "it" && Object.hasOwn(italian, source) ? italian[source] : source;
    let index = 0;
    return values.length ? message.replaceAll("{}", () => String(values[index++])) : message;
}

// Capture only the original markup. Wallet names, messages, invoices and other
// runtime data must never be treated as translation keys.
export function initLanguage(refresh) {
    const picker = document.getElementById("walletLanguage");
    const bindings = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const node = walker.currentNode;
        const source = node.data.trim().replace(/\s+/g, " ");
        if (!Object.hasOwn(italian, source)) continue;
        const original = node.data;
        bindings.push(() => {
            if (node.isConnected) node.data = original.replace(original.trim(), () => tr(source));
        });
    }
    for (const element of document.querySelectorAll("[aria-label],[placeholder],[alt],[title]")) {
        for (const attr of ["aria-label","placeholder","alt","title"]) {
            const source = element.getAttribute(attr);
            if (Object.hasOwn(italian, source)) bindings.push(() => element.setAttribute(attr, tr(source)));
        }
    }
    const title = document.title;
    function render() {
        document.documentElement.lang = language;
        document.title = tr(title);
        picker.value = language;
        for (const apply of bindings) apply();
    }
    render();
    picker.addEventListener("change", () => {
        language = preferredLanguage(picker.value, navigator.language);
        locale = language === "it" ? "it-IT" : "en-US";
        render();
        const notice = document.getElementById("settingsStatus");
        try {
            localStorage.setItem(key, language);
            notice.textContent = "";
        } catch {
            notice.textContent = tr("Language preference could not be saved on this device.");
        }
        refresh();
    });
}
