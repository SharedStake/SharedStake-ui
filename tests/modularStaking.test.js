import test from 'node:test'
import assert from 'node:assert/strict'
import { isValidEthAmount, maxEthInput, MIN_WITHDRAW_WEI, normalizeAmountInput, parseEthAmount, parseLockDays, STAKE_GAS_RESERVE_WEI } from '../src/utils/modularStaking.js'
test('modular staking amount helpers keep wei precision and validate bounds', () => {
  assert.equal(maxEthInput('1234567890123456789', STAKE_GAS_RESERVE_WEI), '1.224567890123456789')
  assert.equal(maxEthInput('10000000000000000', STAKE_GAS_RESERVE_WEI), '')
  assert.equal(maxEthInput('0'), '')
  assert.equal(maxEthInput('invalid'), '')
  assert.equal(parseEthAmount(' 1.000000000000000001 '), 1000000000000000001n)
  assert.equal(parseEthAmount('1e-7'), null)
  assert.equal(parseEthAmount('-1'), null)
  assert.equal(isValidEthAmount('0.000001'), true)
  assert.equal(isValidEthAmount('0'), false)
  assert.equal(isValidEthAmount('0.009999', MIN_WITHDRAW_WEI), false)
  assert.equal(isValidEthAmount('0.01', MIN_WITHDRAW_WEI), true)
  assert.equal(normalizeAmountInput(' 2.5 '), '2.5')
  assert.equal(normalizeAmountInput(3n), '3')
  assert.equal(normalizeAmountInput(1.5), '1.5')
  assert.throws(() => normalizeAmountInput(Infinity))
  assert.equal(parseLockDays('7'), 7)
  assert.equal(parseLockDays('1095'), 1095)
  for (const bad of ['6', '1096', '7.5', '', 'abc']) assert.equal(parseLockDays(bad), null)
})
