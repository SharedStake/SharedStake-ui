const runner =
  typeof Bun !== "undefined"
    ? await import("bun:test")
    : await import("node:test");
const assert = (await import("node:assert/strict")).default;
const test = runner.test;

import BN from "bignumber.js";
import {
  adminFeeCapWei,
  computeMaxDepositWei,
  computeMaxWithdrawWei,
  gasReserveWei,
} from "../src/utils/stakeMax.js";

const ETH = BN(1e18);

test("gas reserve uses maxFeePerGas only (priority fee is included)", () => {
  const reserve = gasReserveWei({
    maxFeePerGas: 100,
    maxPriorityFeePerGas: 50,
  });
  assert.equal(reserve.toString(), BN(100).times(200000).times(1e9).toString());
});

test("deposit max is capped by balance minus gas reserve below reserve returns zero", () => {
  const lowBalance = computeMaxDepositWei({
    ethBalance: ETH.times(0.001),
    gas: { maxFeePerGas: 100, maxPriorityFeePerGas: 5 },
    remaining: ETH.times(10),
  });
  assert.equal(lowBalance.toString(), "0");

  const normal = computeMaxDepositWei({
    ethBalance: ETH,
    gas: { maxFeePerGas: 100, maxPriorityFeePerGas: 5 },
    remaining: ETH.times(10),
  });
  assert.equal(
    normal.toString(),
    ETH.minus(BN(100).times(200000).times(1e9)).toString()
  );
});

test("deposit max is capped by remaining epoch space", () => {
  const epochCap = ETH.times(0.5);
  const amount = computeMaxDepositWei({
    ethBalance: ETH,
    gas: { maxFeePerGas: 100, maxPriorityFeePerGas: 5 },
    remaining: epochCap,
  });
  assert.equal(amount.toString(), epochCap.toString());
});

test("withdraw max caps in wei by admin fee, contract balance and wallet balance", () => {
  const tokenBalance = ETH.times(5);
  const contractBalance = ETH.times(10);
  const walletBalance = ETH.times(4);

  assert.equal(
    computeMaxWithdrawWei({
      tokenBalance,
      adminFeeTotal: ETH,
      contractBalance,
      walletBalance,
    }).toString(),
    walletBalance.toString()
  );

  assert.equal(
    computeMaxWithdrawWei({
      tokenBalance,
      adminFeeTotal: ETH,
      contractBalance,
      walletBalance: ETH.times(10),
    }).toString(),
    tokenBalance.toString()
  );

  assert.equal(
    computeMaxWithdrawWei({
      tokenBalance,
      adminFeeTotal: ETH,
      contractBalance: ETH.times(3),
      walletBalance: ETH.times(10),
    }).toString(),
    ETH.times(3).toString()
  );

  assert.equal(
    computeMaxWithdrawWei({
      tokenBalance,
      adminFeeTotal: 10,
      contractBalance,
      walletBalance,
    }).toString(),
    "0"
  );
});

test("withdraw max returns whole tokens in wei and admin fee cap scales by 320", () => {
  assert.equal(adminFeeCapWei(ETH).toString(), ETH.times(320).toString());
  const amount = computeMaxWithdrawWei({
    tokenBalance: ETH.times(2),
    adminFeeTotal: ETH.times(0.001),
    contractBalance: ETH.times(5),
    walletBalance: ETH.times(4),
  });
  assert.equal(amount.toString(), ETH.times(0.32).toString());
  assert.equal(amount.dividedBy(1e18).toString(), "0.32");
});
