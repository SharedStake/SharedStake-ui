import { ethers } from 'ethers'
export const STAKE_GAS_RESERVE_WEI = 10000000000000000n
export const MIN_WITHDRAW_WEI = 10000000000000000n
export const MAX_LOCK_DAYS = 1095
export function normalizeAmountInput(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid numeric amount')
    return value.toString()
  }
  return typeof value === 'bigint' ? value.toString() : String(value ?? '').trim()
}
export function parseEthAmount(value) {
  try {
    const input = normalizeAmountInput(value)
    if (!input) return null
    const amount = ethers.parseEther(input)
    return amount >= 0n ? amount : null
  } catch { return null }
}
export function isValidEthAmount(value, minWei = 1n) {
  const amount = parseEthAmount(value)
  return amount !== null && amount >= minWei
}
export function maxEthInput(balanceWei, reserveWei = 0n) {
  try {
    const max = BigInt(balanceWei) - BigInt(reserveWei)
    return max > 0n ? ethers.formatEther(max) : ''
  } catch { return '' }
}
export function parseLockDays(value) {
  const days = Number(String(value ?? '').trim())
  return Number.isInteger(days) && days >= 7 && days <= MAX_LOCK_DAYS ? days : null
}
