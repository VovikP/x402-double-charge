// A real x402 seller on localhost with a stand-in facilitator. No chain, no wallet, no money.
// A payment counts as settled when the facilitator accepts its nonce, and each nonce settles once, as on chain.
import { createServer } from "node:http";
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { registerExactEvmScheme as registerServer } from "@x402/evm/exact/server";
import { registerExactEvmScheme as registerClient } from "@x402/evm/exact/client";
import { x402Client } from "@x402/fetch";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const NETWORK = "eip155:84532";
const TX = "0x" + "1".repeat(64);
const listen = handler => new Promise(ok => { const s = createServer(handler).listen(0, "127.0.0.1", () => ok(s)); });
const address = server => `http://127.0.0.1:${server.address().port}`;

/**
 * Faults hit the first payment only:
 *   slowMs           the seller needs this long to answer
 *   settle           "reply-lost" | "pending" (money moves, seller keeps hearing it isn't confirmed) | "nothing" (no money moves)
 *   gateway          "drop" | "504" (money moves, the seller's answer is lost on the way back)
 *   shortOfFunds     the first payment is refused before anything moves
 */
export async function startLab(fault = {}) {
  const settled = new Set();
  let firstNonce, verifyCalls = 0, signatures = 0, paidRequests = 0;

  const facilitator = {
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }], extensions: [], signers: {} }),
    verify: async ({ payload: { authorization: a } }) => {
      if (fault.shortOfFunds && ++verifyCalls === 1) return { isValid: false, invalidReason: "insufficient_funds", payer: a.from };
      if (settled.has(a.nonce)) return { isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used", payer: a.from };
      return { isValid: true, payer: a.from };
    },
    settle: async ({ payload: { authorization: a } }) => {
      const first = a.nonce === (firstNonce ??= a.nonce) && !settled.has(a.nonce);
      const failed = (errorReason, transaction = "") => ({ success: false, errorReason, transaction, network: NETWORK, payer: a.from });
      if (first && fault.settle === "nothing") return failed("unexpected_settle_error");
      settled.add(a.nonce);
      if (first && fault.settle === "reply-lost") throw new Error("facilitator timeout");
      // The seller's SDK asks once more when it gets this reason with a transaction hash. The answer is still "pending".
      if (a.nonce === firstNonce && fault.settle === "pending") return failed("settlement_pending", TX);
      return { success: true, transaction: TX, network: NETWORK, payer: a.from };
    },
  };

  const resourceServer = new x402ResourceServer(facilitator);
  registerServer(resourceServer);
  const app = express();
  app.use(paymentMiddleware({ "GET /report": { accepts: { scheme: "exact", price: "$0.01", network: NETWORK, payTo: "0x0000000000000000000000000000000000000001" } } }, resourceServer));
  app.get("/report", (_req, res) => setTimeout(() => res.send("result"), fault.slowMs ?? 0));
  const seller = await listen(app);

  // Everything goes through a small gateway, so an answer can get lost after the seller has settled.
  const gateway = await listen(async (req, res) => {
    const headers = { ...req.headers };
    delete headers.host; delete headers.connection;
    const answer = await fetch(address(seller) + req.url, { method: req.method, headers });
    const body = await answer.text();
    if (req.headers["payment-signature"] && ++paidRequests === 1) {
      if (fault.gateway === "drop") return req.socket.destroy();
      if (fault.gateway === "504") return res.writeHead(504).end("gateway timeout");
    }
    const out = Object.fromEntries(answer.headers);
    delete out["content-length"]; delete out["transfer-encoding"]; delete out.connection; delete out["keep-alive"];
    if (!res.destroyed) res.writeHead(answer.status, out).end(body);
  });

  const account = privateKeyToAccount(generatePrivateKey());
  const signer = { address: account.address, signTypedData: data => { signatures++; return account.signTypedData(data); } };
  const newClient = () => { const c = new x402Client(); registerClient(c, { signer }); return c; };

  return {
    url: address(gateway) + "/report",
    newClient,
    isSettled: nonce => settled.has(nonce),
    counts: () => ({ settled: settled.size, signatures, paidRequests }),
    close: () => { for (const s of [gateway, seller]) { s.closeAllConnections(); s.close(); } },
  };
}

/** Each case: the money moves once, then something hides that from the buyer. */
export const LOST_ANSWERS = [
  { name: "Buyer times out, seller settles a moment later", fault: { slowMs: 600 }, timeoutMs: 250 },
  { name: "Connection drops after settlement", fault: { gateway: "drop" } },
  { name: "Gateway answers 504 after settlement", fault: { gateway: "504" } },
  { name: "Facilitator settles, its reply to the seller is lost", fault: { settle: "reply-lost" } },
  { name: "Facilitator settles but still reports `settlement_pending`", fault: { settle: "pending" } },
];
