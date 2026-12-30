// Asks the token contract whether an EIP-3009 authorization was used. Read only: no key, no gas.
import { createPublicClient, http, parseAbi } from "viem";

const abi = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);

/** @param rpcUrls for example { "eip155:8453": "https://mainnet.base.org" } */
export function createNonceLookup(rpcUrls) {
  return async function isNonceUsed({ network, asset, payer, nonce }) {
    const url = rpcUrls[network];
    if (!url) throw new Error(`No RPC URL for ${network}`);
    const chain = createPublicClient({ transport: http(url) });
    return chain.readContract({ address: asset, abi, functionName: "authorizationState", args: [payer, nonce] });
  };
}
