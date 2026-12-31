// Minimal Bitcoin Core JSON-RPC client.
import type { RpcConfig } from './config.ts';

/** An error the node returned, with its RPC error code. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/** Bitcoin Core's code for a transaction, block or address it does not have. */
export const RPC_NOT_FOUND = -5;

export class BitcoinRpc {
  constructor(
    private readonly config: RpcConfig,
    private readonly walletName?: string,
  ) {}

  /** Same node, calls routed to one wallet. */
  wallet(name: string): BitcoinRpc {
    return new BitcoinRpc(this.config, name);
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const url = this.walletName ? `${this.config.url}/wallet/${encodeURIComponent(this.walletName)}` : this.config.url;
    const auth = Buffer.from(`${this.config.user}:${this.config.password}`).toString('base64');
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
      body: JSON.stringify({ jsonrpc: '1.0', id: 'azad', method, params }),
    });
    const text = await res.text();
    let body: { result?: T; error?: { code: number; message: string } | null };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`RPC ${method} failed with HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (body.error) throw new RpcError(`RPC ${method}: ${body.error.message} (code ${body.error.code})`, body.error.code);
    return body.result as T;
  }
}
