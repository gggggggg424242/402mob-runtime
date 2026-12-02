import {z} from 'zod';
import {canonical} from './crypto.js';
import {prepareTask,taskSchema} from './protected-json.js';
import {VERIFIER_HASH} from './protected-verifier.js';
import type {ChainSnapshot} from './protected-work-chain.js';
import type {Hex} from 'viem';
export interface ProtectedPolicy {
 protocol:string;
 verifierHash:Hex;
 taskSchema:z.ZodType;
 prepare(raw:unknown):{task:unknown;workHash:Hex};
 evaluate(snapshot:ChainSnapshot,bundle:{task:unknown;result:unknown}):Promise<boolean>;
}
export const jsonWorkPolicy:ProtectedPolicy={protocol:'402mob.protected-json-work.v3',verifierHash:VERIFIER_HASH,taskSchema,
 prepare:prepareTask,async evaluate(_snapshot,bundle){return canonical(bundle.result)===canonical(prepareTask(bundle.task).expected);}};
