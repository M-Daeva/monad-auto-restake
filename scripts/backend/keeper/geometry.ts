// keeper/geometry.ts — per-chain epoch geometry shared by the keeper, the
// keeper manager and the server (localnet fast-epoch override: KNOWLEDGE.md §4;
// mainnet values: autocompound-spec.md §1.1).
export const EPOCH_GEOMETRY: Record<number, { length: number; delay: number }> = {
  20143: { length: 100, delay: 50 }, // solonet
  10143: { length: 50_000, delay: 5_000 }, // testnet
  143: { length: 50_000, delay: 5_000 }, // mainnet
};

/** Fallback block cadence (blocks/second) while the live measurement warms up:
 * solonet ~3 bps (KNOWLEDGE.md §4), testnet/mainnet ~1 bps nominal (the
 * measured cadence re-anchors to the real rate — see measureCadence in
 * keeper.ts). */
export const FALLBACK_BPS: Record<number, number> = { 20143: 3, 10143: 1, 143: 1 };

export function geometryFor(chainId: number): { length: number; delay: number } {
  const geometry = EPOCH_GEOMETRY[chainId];
  if (!geometry) throw new Error(`no epoch geometry for chain id ${chainId}`);
  return geometry;
}

/** Measured block cadence: re-anchors every ≥30 blocks, clamped to sane bounds.
 * Keeps the last measured value between re-anchors (starts at the fallback). */
export function measureCadence(
  block: bigint,
  blockTs: bigint,
  state: { anchor: { block: bigint; ts: bigint }; bps: number } | null,
  fallbackBps: number,
): { anchor: { block: bigint; ts: bigint }; bps: number } {
  if (state && block > state.anchor.block + 30n && blockTs > state.anchor.ts) {
    const bps = Number(block - state.anchor.block) / Number(blockTs - state.anchor.ts);
    return { bps: Math.min(10, Math.max(0.1, bps)), anchor: { block, ts: blockTs } };
  }
  return state ?? { anchor: { block, ts: blockTs }, bps: fallbackBps };
}
