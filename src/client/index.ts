import type {
	KeetaKYCAnchorClientConfig
} from '../services/kyc/client.ts';
import type { KYCEntityType } from '../lib/resolver.ts';
import type {
	KeetaFXAnchorClientConfig
} from '../services/fx/client.ts';
import KeetaKYCAnchorClient from '../services/kyc/client.js';
import KeetaFXAnchorClient from '../services/fx/client.js';
import * as lib from '../lib/index.js';
import * as KeetaNet from '@keetanetwork/keetanet-client';
import type {
	KeetaAssetMovementClientConfig
} from '../services/asset-movement/client.ts';
import KeetaAssetMovementAnchorClient from '../services/asset-movement/client.js';
import type {
	KeetaUsernameAnchorClientConfig
} from '../services/username/client.ts';
import KeetaUsernameAnchorClient from '../services/username/client.js';
import KeetaNotificationAnchorClient from '../services/notification/client.js';
import type {
	KeetaNotificationAnchorClientConfig
} from '../services/notification/client.js';
import KeetaContractsAnchorClient, { KeetaContractsAnchorProvider } from '../services/contracts/client.js';
import type {
	KeetaContractsAnchorClientConfig
} from '../services/contracts/client.js';

// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace KYC {
	export type ClientConfig = KeetaKYCAnchorClientConfig;
	export type EntityType = KYCEntityType;
	export const Client: typeof KeetaKYCAnchorClient = KeetaKYCAnchorClient;
}
// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace FX {
	export type ClientConfig = KeetaFXAnchorClientConfig;
	export const Client: typeof KeetaFXAnchorClient = KeetaFXAnchorClient;
}
// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace AssetMovement {
	export type ClientConfig = KeetaAssetMovementClientConfig;
	export const Client: typeof KeetaAssetMovementAnchorClient = KeetaAssetMovementAnchorClient;
}
// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Username {
	export type ClientConfig = KeetaUsernameAnchorClientConfig;
	export const Client: typeof KeetaUsernameAnchorClient = KeetaUsernameAnchorClient;
}
// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Notification {
	export type ClientConfig = KeetaNotificationAnchorClientConfig;
	export const Client: typeof KeetaNotificationAnchorClient = KeetaNotificationAnchorClient;
}
// TODO: Determine how we want to export the client
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Contracts {
	export type ClientConfig = KeetaContractsAnchorClientConfig;
	export const Client: typeof KeetaContractsAnchorClient = KeetaContractsAnchorClient;
	export const Provider: typeof KeetaContractsAnchorProvider = KeetaContractsAnchorProvider;
}

export {
	lib,
	KeetaNet
};
