// Upgrade authority of a program under the upgradeable BPF loader, read from chain state.
// Program account:     u32 LE tag 2 (Program) || programdata address (32).
// ProgramData account: u32 LE tag 3 (ProgramData) || slot u64 LE || Option<Pubkey> (u8 tag || 32).
import { getAddressDecoder, type Address } from "@solana/kit";

export const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

const tag = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);

export function programDataAddressOf(programAccount: Uint8Array): Address {
  if (programAccount.length < 36 || tag(programAccount) !== 2) throw new Error("not an upgradeable-loader Program account");
  return getAddressDecoder().decode(programAccount.slice(4, 36));
}

/** The upgrade authority, or null when the program is immutable (revoked with --final). */
export function upgradeAuthorityOf(programData: Uint8Array): { readonly slot: bigint; readonly authority: Address | null } {
  if (programData.length < 13 || tag(programData) !== 3) throw new Error("not an upgradeable-loader ProgramData account");
  const slot = new DataView(programData.buffer, programData.byteOffset, programData.byteLength).getBigUint64(4, true);
  const some = programData[12];
  if (some === 0) return { slot, authority: null };
  if (some !== 1 || programData.length < 45) throw new Error("malformed upgrade authority option");
  return { slot, authority: getAddressDecoder().decode(programData.slice(13, 45)) };
}
