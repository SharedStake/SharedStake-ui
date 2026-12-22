/**
 * Pinia store for the SharedStake V2 modular staking protocol
 * (StakingCore / StToken / WstToken / WithdrawalQueueV2).
 *
 * Separating this from the legacy wallet store keeps the new protocol isolated
 * while still sharing the wallet connection (provider/signer) from useWalletStore.
 */
import { defineStore } from 'pinia'
import { ethers } from 'ethers'
import { useWalletStore } from './wallet'
import { normalizeChainId } from '@/utils/common'
import { normalizeAmountInput } from '@/utils/modularStaking'

import stTokenABI from '@/contracts/abis/stToken.json'
import wstTokenABI from '@/contracts/abis/wstToken.json'
import stakingCoreABI from '@/contracts/abis/stakingCore.json'
import withdrawalQueueV2ABI from '@/contracts/abis/withdrawalQueueV2.json'
import stakingRouterABI from '@/contracts/abis/stakingRouter.json'
import feeControllerABI from '@/contracts/abis/feeController.json'
import debtPoolABI from '@/contracts/abis/debtPool.json'
import mainnetAddresses from '@/contracts/addresses/mainnet.json'
import goerliAddresses from '@/contracts/addresses/goerli.json'
import sepoliaAddresses from '@/contracts/addresses/sepolia.json'
import localAddresses from '@/contracts/addresses/local.json'

const ZERO_ADDR = '0x0000000000000000000000000000000000000000'

let initRequestId = 0

const ADDRESS_BOOK_BY_CHAIN = {
  '0x1': mainnetAddresses,
  '0x5': goerliAddresses,
  '0xaa36a7': sepoliaAddresses,
  '0x7a69': localAddresses,
  '0x539': localAddresses, // Ganache-style local chain id
}

function getAddresses(chainId) {
  const cid = normalizeChainId(chainId)
  const source = ADDRESS_BOOK_BY_CHAIN[cid]
  if (!source) return null
  return {
    stakingCore: source.stakingCore || ZERO_ADDR,
    stToken: source.stToken || ZERO_ADDR,
    wstToken: source.wstToken || ZERO_ADDR,
    withdrawalQueueV2: source.withdrawalQueueV2 || ZERO_ADDR,
    stakingRouter: source.stakingRouter || ZERO_ADDR,
    feeController: source.feeController || ZERO_ADDR,
    debtPool: source.debtPool || ZERO_ADDR,
  }
}

export const useModularStakingStore = defineStore('modularStaking', {
  state: () => ({
    chainId: null,
    activeAddress: null,
    connected: false,
    loading: false,
    error: null,

    totalPooledEther: '0',
    totalShares: '0',
    exchangeRate: '1.0',   // stTokens per 1 ETH

    ethBalance: '0',
    stTokenBalance: '0',
    stTokenShares: '0',
    wstTokenBalance: '0',
    wstExchangeRate: '1.0', // stTokens per 1 wstToken

    userRequests: [],        // [{id, owner, stShares, ethAmount, requestedAt, finalized, claimed}]
    nextRequestId: '1',
    lastFinalizedRequestId: '0',

    withdrawalMode: 0,        // 0 = TURBO, 1 = BUNKER
    bunkerMinRequestAge: 0,   // seconds
    bunkerMaxPerFinalize: 0,  // max requests per finalize call in BUNKER mode

    defaultModuleId: null,
    defaultModuleInfo: null,    // { addr, mintCapEth, active, paused, moduleType }
    moduleInflowUsed: '0',      // ETH used in current window (wei)
    moduleInflowLimit: '0',     // ETH limit per window (wei) — 0 = unlimited
    moduleInflowWindowReset: 0, // unix timestamp when window resets

    feeConfig: {
      treasury: 0,
      operator: 0,
      referral: 0,
      debtPool: 0,
    },

    debtPoolInfo: null, // null = not deployed, object = { distributionId, totalAccumulated, totalClaimed }

    contractsDeployed: false,
  }),

  getters: {
    formattedTotalPooled: (state) => {
      try {
        return parseFloat(ethers.formatEther(state.totalPooledEther)).toFixed(4)
      } catch { return '0.0000' }
    },
    formattedEthBalance: (state) => {
      try {
        return parseFloat(ethers.formatEther(state.ethBalance)).toFixed(4)
      } catch { return '0.0000' }
    },
    formattedStTokenBalance: (state) => {
      try {
        return parseFloat(ethers.formatEther(state.stTokenBalance)).toFixed(4)
      } catch { return '0.0000' }
    },
    formattedWstTokenBalance: (state) => {
      try {
        return parseFloat(ethers.formatEther(state.wstTokenBalance)).toFixed(4)
      } catch { return '0.0000' }
    },
    pendingRequests: (state) => state.userRequests.filter(r => !r.finalized),
    finalizedRequests: (state) => state.userRequests.filter(r => r.finalized && !r.claimed),
    claimedRequests: (state) => state.userRequests.filter(r => r.claimed),
    isBunkerMode: (state) => state.withdrawalMode !== 0,
    withdrawalModeLabel: (state) => state.withdrawalMode === 0 ? 'TURBO' : 'BUNKER',

    moduleCapPercent: (state) => {
      try {
        const limit = BigInt(state.moduleInflowLimit || '0')
        const used = BigInt(state.moduleInflowUsed || '0')
        if (limit === 0n) return null
        return Number((used * 100n) / limit)
      } catch {
        return null
      }
    },
  },

  actions: {

    _getContracts() {
      const walletStore = useWalletStore()
      let provider = walletStore.ethersProvider
      if (!provider && typeof window !== 'undefined' && window.ethereum) {
        provider = new ethers.BrowserProvider(window.ethereum)
        walletStore.setEthersProvider(provider)
        if (!walletStore.network && window.ethereum.chainId) {
          walletStore.setNetwork(String(window.ethereum.chainId).toLowerCase())
        }
      }
      if (!provider) return null

      const fallbackWindowChainId =
        typeof window !== 'undefined' && window.ethereum ? window.ethereum.chainId : null
      const chainId = this.chainId || walletStore.network || fallbackWindowChainId
      const addresses = getAddresses(chainId)
      if (!addresses) return null

      const allDeployed = Object.values(addresses).every(a => a !== ZERO_ADDR)
      this.contractsDeployed = allDeployed
      if (!allDeployed) return null

      const make = (abi, addr) => {
        if (!addr || addr === ZERO_ADDR) return null
        return new ethers.Contract(addr, abi, provider)
      }
      const makeSigned = async (abi, addr) => {
        if (!addr || addr === ZERO_ADDR) return null
        const signer = await provider.getSigner()
        return new ethers.Contract(addr, abi, signer)
      }

      return { addresses, make, makeSigned }
    },

    async _withTx(fn) {
      if (this.loading) throw new Error('Transaction already in progress')
      this.loading = true
      this.error = null
      try {
        const result = await fn()
        const walletStore = useWalletStore()
        await this.init(this.chainId, walletStore.address)
        return result
      } catch (e) {
        this.error = e.message
        throw e
      } finally {
        this.loading = false
      }
    },


    async init(chainId, userAddress) {
      const account = userAddress ? String(userAddress).toLowerCase() : null
      const wasLoading = this.loading
      if (String(this.chainId) !== String(chainId) || this.activeAddress !== account) this.$reset()
      Object.assign(this, { chainId, activeAddress: account, connected: !!userAddress, loading: wasLoading })
      const requestId = ++initRequestId
      const isStale = () => requestId !== initRequestId

      const ctx = this._getContracts()
      if (!ctx) {
        Object.assign(this, { contractsDeployed: false, userRequests: [] })
        return
      }

      const { addresses, make } = ctx

      try {
        const stToken = make(stTokenABI, addresses.stToken)
        const wstToken = make(wstTokenABI, addresses.wstToken)
        const queue = make(withdrawalQueueV2ABI, addresses.withdrawalQueueV2)
        const walletStore = useWalletStore()
        const provider = walletStore.ethersProvider

        if (stToken) {
          const [totalPooledEther, totalShares, balance, shares] = await Promise.all([
            stToken.totalPooledEther(), stToken.getTotalShares(),
            ...(userAddress ? [stToken.balanceOf(userAddress), stToken.sharesOf(userAddress)] : []),
          ])
          if (isStale()) return
          this.totalPooledEther = totalPooledEther.toString()
          this.totalShares = totalShares.toString()
          if (userAddress) Object.assign(this, { stTokenBalance: balance.toString(), stTokenShares: shares.toString() })
        }

        if (wstToken) {
          const [rate, balance] = await Promise.all([
            wstToken.stTokensPerToken(), ...(userAddress ? [wstToken.balanceOf(userAddress)] : []),
          ])
          if (isStale()) return
          this.wstExchangeRate = ethers.formatEther(rate)
          if (userAddress) this.wstTokenBalance = balance.toString()
        }

        if (provider && userAddress) {
          const ethBalance = await provider.getBalance(userAddress)
          if (isStale()) return
          this.ethBalance = ethBalance.toString()
        }

        if (queue) {
          const [nextRequestId, lastFinalizedRequestId] = await Promise.all([
            queue.nextRequestId(), queue.lastFinalizedRequestId(),
          ])
          if (isStale()) return
          this.nextRequestId = nextRequestId.toString()
          this.lastFinalizedRequestId = lastFinalizedRequestId.toString()

          try {
            if (typeof queue.withdrawalMode === 'function') {
              const mode = await queue.withdrawalMode()
              if (isStale()) return
              this.withdrawalMode = Number(mode)
            }
            if (typeof queue.bunkerMinRequestAge === 'function') {
              const minAge = await queue.bunkerMinRequestAge()
              if (isStale()) return
              this.bunkerMinRequestAge = Number(minAge)
            }
            if (typeof queue.bunkerMaxRequestsPerFinalize === 'function') {
              const maxPer = await queue.bunkerMaxRequestsPerFinalize()
              if (isStale()) return
              this.bunkerMaxPerFinalize = Number(maxPer)
            }
          } catch (modeErr) {
            console.warn('ModularStakingStore: failed to read withdrawal-mode metadata', modeErr)
          }

          if (userAddress) {
            await this.fetchUserRequests(userAddress, requestId)
            if (isStale()) return
          }
        }

        if (BigInt(this.totalShares) > 0n) {
          const rate = (BigInt(this.totalPooledEther) * BigInt(1e18)) / BigInt(this.totalShares)
          this.exchangeRate = ethers.formatEther(rate)
        }

        try {
          const routerAddr = addresses.stakingRouter
          if (routerAddr && routerAddr !== ZERO_ADDR) {
            const router = make(stakingRouterABI, routerAddr)
            if (router) {
              const modId = await router.defaultModuleId()
              if (isStale()) return
              this.defaultModuleId = modId

              if (modId && modId !== '0x0000000000000000000000000000000000000000000000000000000000000000') {
                const mod = await router.modules(modId)
                if (isStale()) return
                this.defaultModuleInfo = {
                  addr: mod.addr,
                  moduleType: mod.moduleType,
                  mintCapEth: mod.mintCapEth.toString(),
                  active: mod.active,
                  paused: mod.paused,
                }

                const winState = await router.moduleInflowWindowState(modId)
                if (isStale()) return
                this.moduleInflowUsed = winState.inflowEth.toString()

                const limitCfg = await router.moduleInflowLimitConfig(modId)
                if (isStale()) return
                this.moduleInflowLimit = limitCfg.maxInflowEthPerWindow.toString()

                const now = Math.floor(Date.now() / 1000)
                const windowStart = Number(winState.windowStart)
                const windowSeconds = Number(limitCfg.windowSeconds)
                if (windowSeconds > 0) {
                  const elapsed = now - windowStart
                  const remaining = Math.max(0, windowSeconds - (elapsed % windowSeconds))
                  this.moduleInflowWindowReset = now + remaining
                } else {
                  this.moduleInflowWindowReset = 0
                }
              }
            }
          }
        } catch (routerErr) {
          console.warn('ModularStakingStore: failed to read StakingRouter metadata', routerErr)
        }

        try {
          const feeControllerAddr = addresses.feeController
          if (feeControllerAddr && feeControllerAddr !== ZERO_ADDR) {
            const feeController = make(feeControllerABI, feeControllerAddr)
            if (feeController && typeof feeController.getFeeConfig === 'function') {
              const config = await feeController.getFeeConfig()
              if (isStale()) return
              this.feeConfig = {
                treasury: Number(config.treasurySplitBps),
                operator: Number(config.operatorSplitBps),
                referral: Number(config.referralSplitBps),
                debtPool: Number(config.debtPoolSplitBps),
              }
            }
          }
        } catch (feeErr) {
          console.warn('ModularStakingStore: failed to read FeeController config', feeErr)
        }

        try {
          const debtPoolAddr = addresses.debtPool
          if (debtPoolAddr && debtPoolAddr !== ZERO_ADDR) {
            const debtPool = make(debtPoolABI, debtPoolAddr)
            if (debtPool && typeof debtPool.getStats === 'function') {
              const stats = await debtPool.getStats()
              if (isStale()) return
              this.debtPoolInfo = {
                distributionId: stats._currentDistributionId.toString(),
                totalAccumulated: stats._totalAccumulated.toString(),
                totalClaimed: stats._totalClaimed.toString(),
              }
            }
          }
        } catch (debtErr) {
          console.warn('ModularStakingStore: failed to read DebtPool info', debtErr)
        }
      } catch (e) {
        console.error('ModularStakingStore.init error:', e)
        this.error = e.message
      }
    },

    async fetchUserRequests(userAddress, requestId = initRequestId) {
      const ctx = this._getContracts()
      if (!ctx) return

      const { addresses, make } = ctx
      const queue = make(withdrawalQueueV2ABI, addresses.withdrawalQueueV2)
      if (!queue) return

      const nextId = parseInt(this.nextRequestId) || 0
      const requests = []

      for (let id = 1; id < nextId; id++) {
        try {
          const req = await queue.getRequest(id)
          if (req.owner.toLowerCase() === userAddress.toLowerCase()) {
            requests.push({
              id,
              owner: req.owner,
              stShares: req.stShares.toString(),
              ethAmount: req.ethAmount.toString(),
              requestedAt: req.requestedAt != null ? req.requestedAt.toString() : null,
              finalized: req.finalized,
              claimed: req.claimed,
            })
          }
        } catch { /* ignore missing/reverted requests */ }
      }
      if (requestId !== initRequestId) return
      this.userRequests = requests
    },


    async stake(ethAmountStr, opts = {}) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available on this network')

        const { addresses, makeSigned } = ctx

        let contract = null
        let contractName = 'StakingRouter'
        if (addresses.stakingRouter && addresses.stakingRouter !== ZERO_ADDR) {
          contract = await makeSigned(stakingRouterABI, addresses.stakingRouter)
        }
        if (!contract) {
          contract = await makeSigned(stakingCoreABI, addresses.stakingCore)
          contractName = 'StakingCore'
        }
        if (!contract) throw new Error(`${contractName} not deployed`)

        const amount = ethers.parseEther(normalizeAmountInput(ethAmountStr))
        const referralAddressInput =
          typeof opts === 'string'
            ? opts
            : typeof opts === 'object' && opts !== null
              ? opts.referralAddress
              : null
        const referralCodeHashInput =
          typeof opts === 'object' && opts !== null ? opts.referralCodeHash : null

        let referralAddress = ZERO_ADDR
        try {
          if (referralAddressInput && ethers.isAddress(referralAddressInput)) {
            const canonical = ethers.getAddress(referralAddressInput)
            if (canonical !== ZERO_ADDR) {
              referralAddress = canonical
            }
          }
        } catch {
          referralAddress = ZERO_ADDR
        }

        let referralCodeHash = null
        if (typeof referralCodeHashInput === 'string' && ethers.isHexString(referralCodeHashInput, 32)) {
          referralCodeHash = referralCodeHashInput
        }

        const hasSubmitWithReferralCode =
          typeof contract.submitWithReferralCode === 'function' &&
          contract.interface &&
          typeof contract.interface.hasFunction === 'function' &&
          contract.interface.hasFunction('submitWithReferralCode(bytes32)')

        let tx
        if (referralCodeHash && hasSubmitWithReferralCode) {
          tx = await contract.submitWithReferralCode(referralCodeHash, { value: amount })
        } else if (referralAddress !== ZERO_ADDR) {
          tx = await contract.submit(referralAddress, { value: amount })
        } else {
          tx = await contract.submit(ZERO_ADDR, { value: amount })
        }

        await tx.wait()
        return tx
      })
    },

    async wrap(stAmountStr) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available')

        const { addresses, makeSigned } = ctx
        const wstToken = await makeSigned(wstTokenABI, addresses.wstToken)
        const stToken = await makeSigned(stTokenABI, addresses.stToken)
        if (!wstToken || !stToken) throw new Error('Contracts not deployed')

        const amount = ethers.parseEther(normalizeAmountInput(stAmountStr))

        const allowance = await stToken.allowance(await stToken.runner.getAddress(), addresses.wstToken)
        if (allowance < amount) {
          const approveTx = await stToken.approve(addresses.wstToken, amount)
          await approveTx.wait()
        }

        const wrapTx = await wstToken.wrap(amount)
        await wrapTx.wait()
        return wrapTx
      })
    },

    async unwrap(wstAmountStr) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available')

        const { addresses, makeSigned } = ctx
        const wstToken = await makeSigned(wstTokenABI, addresses.wstToken)
        if (!wstToken) throw new Error('WstToken not deployed')

        const amount = ethers.parseEther(normalizeAmountInput(wstAmountStr))
        const tx = await wstToken.unwrap(amount)
        await tx.wait()
        return tx
      })
    },

    async requestWithdrawal(stAmountStr) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available')

        const { addresses, makeSigned } = ctx
        const queue = await makeSigned(withdrawalQueueV2ABI, addresses.withdrawalQueueV2)
        if (!queue) throw new Error('WithdrawalQueueV2 not deployed')

        const walletStore = useWalletStore()
        const amount = ethers.parseEther(normalizeAmountInput(stAmountStr))
        const tx = await queue.requestWithdrawals([amount], walletStore.address)
        await tx.wait()
        return tx
      })
    },

    async claimWithdrawal(requestId) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available')

        const { addresses, makeSigned } = ctx
        const queue = await makeSigned(withdrawalQueueV2ABI, addresses.withdrawalQueueV2)
        if (!queue) throw new Error('WithdrawalQueueV2 not deployed')

        const walletStore = useWalletStore()
        const tx = await queue.claimWithdrawal(requestId, walletStore.address)
        await tx.wait()
        return tx
      })
    },

    async finalize(lastRequestId) {
      return this._withTx(async () => {
        const ctx = this._getContracts()
        if (!ctx) throw new Error('Contracts not available')

        const { addresses, makeSigned } = ctx
        const queue = await makeSigned(withdrawalQueueV2ABI, addresses.withdrawalQueueV2)
        if (!queue) throw new Error('WithdrawalQueueV2 not deployed')

        const tx = await queue.finalize(lastRequestId)
        await tx.wait()
        return tx
      })
    },
  },
})
