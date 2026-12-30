// Runs every case twice: with the standard client and with payOnce. The buyer's app retries once after a failure.
import { readFileSync } from "node:fs";
import { wrapFetchWithPayment } from "@x402/fetch";
import { LOST_ANSWERS, startLab } from "./lab.mjs";
import { createPayOnce } from "./pay-once.mjs";

const version = JSON.parse(readFileSync(new URL("./node_modules/@x402/fetch/package.json", import.meta.url))).version;
const wait = ms => new Promise(done => setTimeout(done, ms));

const buyers = {
  standard: lab => { const pay = wrapFetchWithPayment(fetch, lab.newClient()); return (_id, init) => pay(lab.url, init); },
  payOnce: lab => { const pay = createPayOnce({ client: lab.newClient() }); return (id, init) => pay(id, lab.url, init); },
};

async function attempt(call) {
  try { const res = await call(); return res.ok && (await res.text()) === "result"; } catch { return false; }
}

async function run(buyer, { fault, timeoutMs, purchases = ["order-1"] }) {
  const lab = await startLab(fault);
  try {
    const buy = buyers[buyer](lab);
    let delivered = 0;
    for (const id of purchases) {
      let ok = await attempt(() => buy(id, timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}));
      if (!ok) { await wait(700); ok = await attempt(() => buy(id, {})); }
      if (ok) delivered++;
    }
    return { ...lab.counts(), delivered };
  } finally { lab.close(); }
}

const cases = [
  { name: "Nothing goes wrong", fault: {} },
  { name: "Payment refused before settlement, then retried", fault: { shortOfFunds: true } },
  { name: "Two separate purchases", fault: {}, purchases: ["order-1", "order-2"] },
  ...LOST_ANSWERS,
];
const show = r => `${r.settled}, ${r.delivered ? "yes" : "no"}`;
console.log(`x402 ${version}. Payments settled, and whether the buyer got the result:\n`);
console.log("| Case | Standard client | payOnce |\n|---|---|---|");
for (const c of cases) console.log(`| ${c.name} | ${show(await run("standard", c))} | ${show(await run("payOnce", c))} |`);
