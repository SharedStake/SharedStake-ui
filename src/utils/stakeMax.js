import BN from "bignumber.js";

export const STAKE_GAS_LIMIT = 200000;
export const GWEI_TO_WEI = 1000000000;
export const ADMIN_FEE_MULTIPLIER = 320;
export const MIN_ADMIN_FEE = 10;

export function gasReserveWei(gas, gasLimit = STAKE_GAS_LIMIT) {
  if (!gas) return BN(0);
  return BN(gas.maxFeePerGas)
    .multipliedBy(gasLimit)
    .multipliedBy(GWEI_TO_WEI);
}

export function computeMaxDepositWei({
  ethBalance,
  gas,
  remaining,
  gasLimit = STAKE_GAS_LIMIT,
}) {
  const spendable = BN(ethBalance).minus(gasReserveWei(gas, gasLimit));
  const balanceCap = spendable.gt(0) ? spendable : BN(0);
  const epochCap = BN(remaining);
  if (epochCap.lte(0)) return BN(0);
  return balanceCap.lt(epochCap) ? balanceCap : epochCap;
}

export function adminFeeCapWei(adminFeeTotal) {
  const fee = BN(adminFeeTotal);
  return fee.gt(MIN_ADMIN_FEE)
    ? fee.multipliedBy(ADMIN_FEE_MULTIPLIER)
    : BN(0);
}

export function computeMaxWithdrawWei({
  tokenBalance,
  adminFeeTotal,
  contractBalance,
  walletBalance,
}) {
  let max = BN(tokenBalance);
  const caps = [adminFeeCapWei(adminFeeTotal), BN(contractBalance)];
  if (walletBalance !== undefined && walletBalance !== null) {
    caps.push(BN(walletBalance));
  }
  for (const cap of caps) {
    if (max.gt(cap)) max = cap;
  }
  return max.lt(0) ? BN(0) : max;
}
