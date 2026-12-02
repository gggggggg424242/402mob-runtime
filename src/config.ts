import { privateKeyToAccount } from "viem/accounts";
import { resolve } from "node:path";
import { isAddress, type Address, type Hex } from "viem";

export interface Config {
  host: string; port: number; origin: string; database: string;
  encryptionKey: Buffer; adminToken: string; merchant: Address | undefined;
  facilitator: string; facilitatorToken: string | undefined; rpc: string;
  retentionMs: number; maxResultBytes: number; confirmations: bigint;
  mppEnabled?: boolean; mppSecretKey?: string | undefined;
  trustProxyHops?: number;
  protectedWorkContract?: Address; protectedWorkEvaluatorKey?: Hex;
  protectedInspectionContract?:Address; protectedInspectionEvaluatorKey?:Hex;
  protectedWorkUrgentRelayKey?: Hex; protectedWorkRelayDailyBudget?: bigint; protectedWorkRelayKey?: Hex; protectedWorkRelayMaxFee?: bigint; protectedWorkRelayDailyLimit?: number;
}

function integer(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

export function parsePublicOrigin(value: string): URL {
  const origin = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (!(origin.protocol === "https:" || (local && origin.protocol === "http:")) || origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error("PUBLIC_ORIGIN must be an HTTPS origin (HTTP allowed on localhost)");
  }
  return origin;
}

export function readConfig(): Config {
  const port = integer("PORT", 4020, 1, 65535);
  const origin = parsePublicOrigin(process.env.PUBLIC_ORIGIN ?? `http://localhost:${port}`);
  const key = process.env.RESULT_ENCRYPTION_KEY ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(key)) throw new Error("RESULT_ENCRYPTION_KEY must be 32 random bytes as 64 hex characters");
  const adminToken = process.env.ADMIN_TOKEN ?? "";
  if (adminToken.length < 32) throw new Error("ADMIN_TOKEN must contain at least 32 random characters");
  const mppEnabledValue=process.env.MPP_ENABLED??"false";
  if(!["true","false"].includes(mppEnabledValue))throw new Error("MPP_ENABLED must be true or false");
  const mppEnabled=mppEnabledValue==="true",mppSecretKey=process.env.MPP_SECRET_KEY;
  if(mppEnabled&&(!mppSecretKey||Buffer.byteLength(mppSecretKey)<32))throw new Error("MPP_SECRET_KEY must contain at least 32 bytes when MPP_ENABLED=true");
  const merchant = process.env.MERCHANT_ADDRESS;
  if (merchant && (!isAddress(merchant) || /^0x0{40}$/i.test(merchant))) throw new Error("Invalid MERCHANT_ADDRESS");
  const protectedWorkContract=process.env.PROTECTED_WORK_CONTRACT;
  const protectedWorkEvaluatorKey=process.env.PROTECTED_WORK_EVALUATOR_PRIVATE_KEY;
  if(Boolean(protectedWorkContract)!==Boolean(protectedWorkEvaluatorKey))throw new Error("Set both PROTECTED_WORK_CONTRACT and PROTECTED_WORK_EVALUATOR_PRIVATE_KEY, or neither");
  if(protectedWorkContract&&(!isAddress(protectedWorkContract)||/^0x0{40}$/i.test(protectedWorkContract)))throw new Error("Invalid PROTECTED_WORK_CONTRACT");
  if(protectedWorkEvaluatorKey){
    if(!/^0x[0-9a-fA-F]{64}$/.test(protectedWorkEvaluatorKey))throw new Error("Invalid PROTECTED_WORK_EVALUATOR_PRIVATE_KEY");
    try{privateKeyToAccount(protectedWorkEvaluatorKey as Hex);}catch{throw new Error("Invalid PROTECTED_WORK_EVALUATOR_PRIVATE_KEY");}
  }
  const protectedInspectionContract=process.env.PROTECTED_INSPECTION_CONTRACT,protectedInspectionEvaluatorKey=process.env.PROTECTED_INSPECTION_EVALUATOR_PRIVATE_KEY;
  if(Boolean(protectedInspectionContract)!==Boolean(protectedInspectionEvaluatorKey))throw new Error('Set both PROTECTED_INSPECTION_CONTRACT and PROTECTED_INSPECTION_EVALUATOR_PRIVATE_KEY, or neither');
  if(protectedInspectionContract&&(!isAddress(protectedInspectionContract)||/^0x0{40}$/i.test(protectedInspectionContract)||protectedInspectionContract.toLowerCase()===protectedWorkContract?.toLowerCase()))throw new Error('Inspection requires its own nonzero contract address');
  if(protectedInspectionEvaluatorKey){try{if(!/^0x[0-9a-fA-F]{64}$/.test(protectedInspectionEvaluatorKey))throw new Error();const a=privateKeyToAccount(protectedInspectionEvaluatorKey as Hex);if(protectedWorkEvaluatorKey&&a.address===privateKeyToAccount(protectedWorkEvaluatorKey as Hex).address)throw new Error();}catch{throw new Error('Inspection requires a valid dedicated evaluator key');}}
  const urgentKey=process.env.PROTECTED_WORK_URGENT_RELAY_PRIVATE_KEY,relayBudget=process.env.PROTECTED_WORK_RELAY_DAILY_L2_BUDGET_WEI;
  const protectedWorkRelayKey=process.env.PROTECTED_WORK_RELAY_PRIVATE_KEY;
  const protectedWorkRelayFee=process.env.PROTECTED_WORK_RELAY_MAX_FEE_PER_GAS_WEI;
  if(protectedWorkRelayKey){
    if(!protectedWorkContract||!protectedWorkEvaluatorKey||!/^0x[0-9a-fA-F]{64}$/.test(protectedWorkRelayKey)||!protectedWorkRelayFee||!/^[1-9][0-9]{0,11}$/.test(protectedWorkRelayFee))throw new Error("Relay requires protected work configuration, a dedicated key and a positive max fee per gas (at most 999999999999 wei)");
    try{if(privateKeyToAccount(protectedWorkRelayKey as Hex).address===privateKeyToAccount(protectedWorkEvaluatorKey as Hex).address)throw new Error();}catch{throw new Error("Invalid or non-dedicated PROTECTED_WORK_RELAY_PRIVATE_KEY");}
    if(!urgentKey||!relayBudget||!/^[1-9][0-9]{0,20}$/.test(relayBudget))throw new Error('Relay requires a separate urgent key and positive daily L2 budget');
    try{const addresses=[protectedWorkRelayKey,protectedWorkEvaluatorKey,urgentKey].map(k=>privateKeyToAccount(k as Hex).address);if(new Set(addresses).size!==3)throw new Error();}catch{throw new Error('Invalid or non-dedicated urgent relay key');}
  }else if(urgentKey||relayBudget)throw new Error('Relay requires normal key before urgent key/budget');
  else if(protectedWorkRelayFee)throw new Error("Relay max fee requires PROTECTED_WORK_RELAY_PRIVATE_KEY");
  const facilitator = new URL(process.env.FACILITATOR_URL ?? "https://facilitator.payai.network");
  const rpc = new URL(process.env.BASE_RPC_URL ?? "https://mainnet.base.org");
  for (const url of [facilitator, rpc]) {
    if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Facilitator and RPC URLs must use HTTPS without embedded credentials or fragments");
  }
  return {
    host: process.env.HOST ?? "127.0.0.1", port, origin: origin.origin,
    trustProxyHops: integer("TRUST_PROXY_HOPS", 0, 0, 3),
    database: resolve(process.env.DATABASE_PATH ?? "./data/402mob.db"),
    encryptionKey: Buffer.from(key, "hex"), adminToken, merchant: merchant as Address | undefined,
    mppEnabled,mppSecretKey,
    ...(protectedWorkRelayKey?{protectedWorkUrgentRelayKey:urgentKey as Hex,protectedWorkRelayDailyBudget:BigInt(relayBudget!),protectedWorkRelayKey:protectedWorkRelayKey as Hex,protectedWorkRelayMaxFee:BigInt(protectedWorkRelayFee!),protectedWorkRelayDailyLimit:integer("PROTECTED_WORK_RELAY_DAILY_LIMIT",25,1,1000)}:{}),
    ...(protectedWorkContract&&protectedWorkEvaluatorKey?{protectedWorkContract:protectedWorkContract as Address,protectedWorkEvaluatorKey:protectedWorkEvaluatorKey as Hex}:{}),
    ...(protectedInspectionContract&&protectedInspectionEvaluatorKey?{protectedInspectionContract:protectedInspectionContract as Address,protectedInspectionEvaluatorKey:protectedInspectionEvaluatorKey as Hex}:{}),
    facilitator: facilitator.href.replace(/\/$/, ""), facilitatorToken: process.env.FACILITATOR_TOKEN,
    rpc: rpc.href, retentionMs: integer("RETENTION_DAYS", 7, 1, 90) * 86_400_000,
    maxResultBytes: integer("MAX_RESULT_BYTES", 1_048_576, 1024, 10_485_760),
    confirmations: BigInt(integer("BASE_CONFIRMATIONS", 3, 1, 100)),
  };
}
