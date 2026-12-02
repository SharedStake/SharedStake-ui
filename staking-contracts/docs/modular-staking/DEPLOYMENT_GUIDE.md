# SharedStake V2 Modular Staking Deployment Guide

This guide documents the deployment sequence for the SharedStake V2 modular staking system.

## Deployment Sequence

| #   | Script                             | Contract                    | Env Vars                                               | Role Wiring                                                                                                       |
| --- | ---------------------------------- | --------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 1   | 001_stToken.ts                     | StToken                     | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 2   | 002_wstToken.ts                    | WstToken                    | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 3   | 003_feeController.ts               | FeeController               | V2_GOV_ADDRESS, V2_OPERATOR_ADDRESS             | N/A                                                                                                               |
| 4   | 004_stakingCore.ts                 | StakingCore                 | V2_GOV_ADDRESS                                  | Grants MINTER on StToken, ORACLE to OracleAdapter/gov, sets FeeController and ReferralCodeRegistry                |
| 5   | 005_withdrawalQueue.ts             | WithdrawalQueueV2           | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 6   | 006_referralCodeRegistry.ts        | ReferralCodeRegistry        | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 7   | 007_stakingRouter.ts               | StakingRouter               | V2_GOV_ADDRESS                                  | Grants MINTER on StToken, sets FeeController and ReferralCodeRegistry                                             |
| 8   | 008_validatorModule.ts             | ValidatorModule             | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 9   | 009_oracleAdapter.ts               | OracleAdapter               | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 10  | 010_lstWrapModule.ts               | LSTWrapModule               | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 11  | 011_stTokenERC4626Wrapper.ts       | StTokenERC4626Wrapper       | V2_GOV_ADDRESS, optional V2_WRAPPER_SEED_AMOUNT | Seeds the wrapper on non-local networks when configured                                                           |
| 12  | *(012_dvtModule.ts — deferred)*    | DVTModule                   | *Not part of PR 379. Deploy separately via feat/dvt-module (PR 381) after audit.* | N/A                                               |
| 13  | 013_quorumOracleAdapter.ts         | QuorumOracleAdapter         | V2_GOV_ADDRESS                                  | N/A                                                                                                               |
| 14  | 014_governance.ts                  | GovernanceTimelock          | V2_GOV_ADDRESS, V2_SGT_ADDRESS (non-local)             | Grants Timelock roles, renounces admin, transfers VoteEscrowV2.gov (idempotent on resume)                         |
| 15  | 015_governanceHandover.ts          | N/A                         | V2_GOV_ADDRESS                                  | Transfers DEFAULT_ADMIN_ROLE and GOV to Timelock for all governed contracts                                       |
| 16  | 016_referralCodeRegistryWiring.ts  | N/A                         | V2_GOV_ADDRESS                                  | Additional role wiring for referral system                                                                        |
| 17  | 017_referralRegistry.ts            | ReferralRegistry            | V2_GOV_ADDRESS                                  | Grants ROUTER to StakingCore/StakingRouter, FEE_CTRL to StakingRouter, sets registry on StakingCore/StakingRouter |
| 18  | 018_debtPool.ts                    | DebtPool                    | V2_GOV_ADDRESS                                  | Updates FeeController.setRecipients() to include DebtPool address                                                 |
| 19  | 019_institutionalPolicyRegistry.ts | InstitutionalPolicyRegistry | V2_GOV_ADDRESS                                  | Optional module policy gates                                                                                      |
| 20  | 020_operatorRegistry.ts            | OperatorRegistry            | V2_GOV_ADDRESS, V2_SGT_ADDRESS                  | Sets default bond config, optional NFT credit, grants CALLER to ValidatorModule                                   |
| 21  | 021_migrationHelper.ts             | MigrationHelper             | V2_GOV_ADDRESS                                  | Deploys non-custodial migration signal helper for router replacement notices                                      |

## Environment Variables

- `V2_GOV_ADDRESS`: Governance multisig address (required for non-local networks)
- `V2_OPERATOR_ADDRESS`: Operator address (optional, defaults to governance on local)
- `V2_NODE_OPERATOR_ADDRESS`: Keeper EOA address (required on non-local networks at handover; holds the automated keeper roles)
- `V2_ORACLE_SUBMITTER_ADDRESSES`: Comma-separated list of oracle submitter addresses (required for non-local networks)
- `V2_SGT_ADDRESS`: SGT token address for VoteEscrowV2 (`014_governance.ts`) and OperatorRegistry (`020_operatorRegistry.ts`) on non-local networks (`014` verifies contract code and ERC-20 `decimals()`/`totalSupply()` before deploying VoteEscrowV2)
- `V2_OPERATOR_ETH_BOND_PER_SLOT`, `V2_OPERATOR_SGT_BOND_PER_SLOT`, `V2_OPERATOR_MAX_SLOTS`: optional OperatorRegistry bond tier overrides
- `V2_OPERATOR_NFT_ADDRESS` or `NFT_CONTRACT_ADDRESS`: optional ERC-721 contract for operator NFT bond credit
- `V2_OPERATOR_NFT_SGT_CREDIT`: optional SGT-denominated credit per locked NFT
- `V2_WRAPPER_SEED_AMOUNT`: optional stToken seed for `StTokenERC4626Wrapper`, default `0.001` on non-local networks. Set to `0` only for an intentionally unseeded wrapper deployment.

Role placement after handover (015):

- Guardian multisig (`GUARDIAN_MULTISIG` or `V2_GUARDIAN_ADDRESS`, required on non-local networks): holds GUARDIAN (pause, queue finalize) on StakingRouter, ValidatorModule, WithdrawalQueueV2 and the other contracts with a GUARDIAN role, next to the timelock, and timelock CANCELLER (granted in 014). It must be a contract wallet distinct from the deployer/signer, the timelock and the keeper; the handover rejects zero, those addresses, and an address without code.
- Keeper EOA (`V2_NODE_OPERATOR_ADDRESS` or `NODE_OPERATOR_ADDRESS`, required on non-local networks; must not be zero, the timelock, the guardian, or on non-local networks the deployer/signer): holds NODE_OPERATOR on ValidatorModule and StakingCore (automated keeper roles). ValidatorModule holds OperatorRegistry.CALLER.
- Timelock: holds DEFAULT_ADMIN, GOV, ADMIN-type roles (DebtPool ADMIN, WithdrawalQueueV2 ORACLE, POLICY_ADMIN, CODE_ADMIN), VoteEscrowV2 gov and MigrationHelper GOV (021 deploys it with GOV = the timelock). Admin changes sit behind the timelock delay.
- What the deployer and signer keep at the end of 015:
  - Sepolia / mainnet (one key, so deployer == signer): nothing. 014 renounces TIMELOCK_ADMIN_ROLE; 015 renounces timelock EXECUTOR and CANCELLER (the Governor holds EXECUTOR, the guardian holds CANCELLER). The one exception is SUBMITTER on the oracle adapters if the key is listed in `V2_ORACLE_SUBMITTER_ADDRESSES`; otherwise 015 revokes it.
  - Hardhat (named accounts): the deployer keeps SUBMITTER on OracleAdapterValidator and QuorumOracleAdapter (it is the sole local submitter and the adapters refuse removing the last one, `CannotRemoveLastSubmitter`). The `multiSig` signer keeps timelock EXECUTOR and CANCELLER for tests. Nothing else.
  - Localhost (one key, no `multiSig`/`alice`/`bob`): same as hardhat, with signer == deployer; guardian and keeper fall back to env addresses, else fixed test addresses (`0x...0a11ce`, `0x...0b0b`).
  - 015 ends with a post-condition that throws if the signer or deployer holds anything outside that list, if the guardian lacks GUARDIAN or timelock CANCELLER, or if the timelock lacks DEFAULT_ADMIN on a governed contract.
- Preflight: `preflightEnv()` runs first in 001 (non-local) and again in 015, so missing guardian/keeper env fails before any transaction.
- Re-runs: `014` is idempotent across interruptions (skips already-granted Timelock roles, already-renounced admin, and already-transferred `VoteEscrowV2.gov`). `015` invoked alone is idempotent (grants skip if held, revokes skip if absent). A tagged re-run (`--tags governance-handover` or `modular-staking`) is not: it re-executes dependency scripts that fail once the deployer/signer has given up admin roles (`004` `addMinter`, or `014` if roles are missing after `015` revoked `EXECUTOR`/`CANCELLER`). Resume a partial handover with `015` alone.
- Keepers: `withdrawalFinalizer` and `balanceMonitor` sign with `GUARDIAN_PRIVATE_KEY`, but the guardian is now a multisig and cannot sign them. They need their own keeper role; a FINALIZER role is planned on the accounting branch. The keepers are unchanged here.
- On hardhat, named accounts `alice` (guardian) and `bob` (keeper) are used.

## Deployment Commands

### Local Deployment

```bash
npx hardhat deploy --network hardhat --tags modular-staking
```

### Sepolia Deployment

```bash
npx hardhat deploy --network sepolia --tags modular-staking
```

### Mainnet Deployment

```bash
npx hardhat deploy --network mainnet --tags modular-staking
```

## Role Wiring Summary

### StToken Roles

- **MINTER**: Granted to StakingCore, StakingRouter
- **DEFAULT_ADMIN_ROLE**: Transferred to GovernanceTimelock

### FeeController Roles

- **DEFAULT_ADMIN_ROLE**: Transferred to GovernanceTimelock
- **GOV**: Transferred to GovernanceTimelock
- **Recipients**: Treasury, Operator, ReferralRegistry, DebtPool

### StakingCore Roles

- **ORACLE**: Granted to OracleAdapter (or gov as placeholder)
- **GOV**: Transferred to GovernanceTimelock
- **DEFAULT_ADMIN_ROLE**: Transferred to GovernanceTimelock

### ReferralRegistry Roles

- **ROUTER**: Granted to StakingCore, StakingRouter
- **FEE_CTRL**: Granted to FeeController
- **GOV**: Transferred to GovernanceTimelock
- **DEFAULT_ADMIN_ROLE**: Transferred to GovernanceTimelock

### DebtPool Roles

- **GOV**: Transferred to GovernanceTimelock
- **ADMIN**: Set to gov initially
- **FEE_CONTROLLER**: Granted to FeeController
- **DEFAULT_ADMIN_ROLE**: Transferred to GovernanceTimelock

### OperatorRegistry Roles

- **GOV**: GovernanceTimelock or configured governance signer
- **CALLER**: ValidatorModule (DVTModule will be granted CALLER when PR 381 ships)
- **DEFAULT_ADMIN_ROLE**: Governance
- **Optional NFT credit**: enabled only when NFT env vars are set; credit cannot be changed while NFTs are escrowed

### MigrationHelper Controls

- **GOV**: Announces, cancels, and activates router migration notices
- **Delay**: 14-day activation delay enforced by the contract

## Post-Deployment Verification

After deployment, run `npx hardhat run scripts/verify-deployment.ts --network <network>`. Off local networks it needs the same handover env as 015 (`GUARDIAN_MULTISIG` or `V2_GUARDIAN_ADDRESS`, and `V2_NODE_OPERATOR_ADDRESS` or `NODE_OPERATOR_ADDRESS`); it then checks that the timelock and guardian hold what 015 grants on every governed contract, and that no named deploy account holds an admin-class role. Also verify the following:

1. All contracts have correct governance addresses
2. Role assignments match the wiring summary above
3. FeeController recipients include all four addresses
4. ReferralRegistry is properly wired to StakingCore and StakingRouter
5. StakingCore ORACLE role is granted to OracleAdapter
6. OperatorRegistry is wired to ValidatorModule (DVTModule wiring happens in PR 381)
7. Optional NFT credit is configured only on approved chains
8. MigrationHelper references the active StakingRouter and governance
9. All DEFAULT_ADMIN_ROLE and GOV roles are transferred to Timelock
10. StTokenERC4626Wrapper is seeded on non-local deployments unless governance explicitly set `V2_WRAPPER_SEED_AMOUNT=0`; the deployer must hold enough stToken to complete that seed deposit

## UUPS Proxy Upgrade Operational Requirements

### `.openzeppelin/` network metadata files

When `deployProxy()` runs against a real network (mainnet, sepolia), the `@openzeppelin/hardhat-upgrades` plugin writes proxy + implementation metadata to:

```
staking-contracts/.openzeppelin/mainnet.json
staking-contracts/.openzeppelin/sepolia.json
```

**These files are tracked in git** (only `unknown-*.json` ephemeral dev files are gitignored). This is intentional and required:

- `upgrades.upgradeProxy(proxy, NewFactory)` uses this file to validate that the new implementation's storage layout is compatible with the proxy's current storage layout.
- If this file is lost (machine failure, gitignore accident), `upgradeProxy()` will refuse to run without `--unsafeSkipStorageCheck`, which bypasses the safety validation.

**Deployment runbook:**
1. After every production `deployProxy()` run, commit the updated `.openzeppelin/<network>.json`.
2. Before every production `upgradeProxy()` run, verify the `.openzeppelin/<network>.json` in the repo matches the live proxy addresses on-chain.
3. If the file is missing, re-generate it by running `npx hardhat run scripts/sync-oz-manifest.ts --network mainnet` (or manually reconstruct using on-chain ERC-1967 slot reads).

## Troubleshooting

### Governance Address Missing

If you see the "No governance address configured" error, set the `V2_GOV_ADDRESS` environment variable.

### Oracle Submitter Missing

If you see the "No oracle submitter addresses configured" error, set the `V2_ORACLE_SUBMITTER_ADDRESSES` environment variable with comma-separated addresses.

### Role Granting Failures

If role granting fails, ensure the deployer account has sufficient permissions or use the multi-sig signer for governance operations.

### Module Paused Before Seed

If a module deploy (008/010) fails after the router registered the module and a dark-launch pause was requested, the module is left paused with no router shares, and a rerun stops with "Module is paused and the router has no shares". The script does not unpause an unseeded module, because the first mint would be exposed. Recover by hand: GOV `unpauseModule(moduleId)` and a seed `submitToModule(moduleId, address(0))` in the same block (one bundle), then GUARDIAN `pauseModule(moduleId)` if the dark launch should continue. Then rerun the deploy.

### Wrapper Seed Funding Missing

If `011_stTokenERC4626Wrapper.ts` fails with an insufficient stToken seed balance, fund the deployer with at least `V2_WRAPPER_SEED_AMOUNT` stToken and rerun the deploy. OpenZeppelin ERC-4626 virtual shares make donation attacks non-profitable; the deploy seed is defense-in-depth against griefing small deposits into zero-share reverts. Set `V2_WRAPPER_SEED_AMOUNT=0` only when governance intentionally accepts an unseeded wrapper.
