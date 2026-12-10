import type { KeetaAnchorReplayGuard } from './replay-guard.js';
import type { DurableObjectNamespaceLike } from '../cloudflare/durable-object.js';
import { DEFAULT_STORAGE_OBJECT_NAME, callStorageDurableObject } from '../cloudflare/durable-object.js';

export class DurableObjectReplayGuard implements KeetaAnchorReplayGuard {
	readonly #namespace: DurableObjectNamespaceLike;
	readonly #objectName: string;

	constructor(options: { namespace: DurableObjectNamespaceLike; objectName?: string | undefined; }) {
		this.#namespace = options.namespace;
		this.#objectName = options.objectName ?? DEFAULT_STORAGE_OBJECT_NAME;
	}

	async claim(key: string, expiresAt: Date): Promise<boolean> {
		const result = await callStorageDurableObject(this.#namespace, this.#objectName, { operation: 'replay.claim', key, expiresAt: expiresAt.valueOf() });
		if (typeof result !== 'boolean') {
			throw(new Error('internal error: The storage Durable Object returned no claim result'));
		}

		return(result);
	}
}
