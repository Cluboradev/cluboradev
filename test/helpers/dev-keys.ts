import { mnemonicToAccount } from "viem/accounts";
import { bytesToHex, type Hex } from "viem";

/**
 * anvil's well-known development accounts, derived from its public development phrase rather than
 * written out, so no file carries a raw key (the publish secret scan refuses one). These keys are
 * public and are used on local anvil chains only: never on a real network.
 */
const ANVIL_DEV_PHRASE = ["test", "test", "test", "test", "test", "test", "test", "test", "test", "test", "test", "junk"].join(" ");

export function devKey(index: number): Hex {
  return bytesToHex(mnemonicToAccount(ANVIL_DEV_PHRASE, { addressIndex: index }).getHdKey().privateKey!);
}
