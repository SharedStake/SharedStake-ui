# Fizz Suite

## What Is Here

- `Base.sol`: shared setup, deployed contract references, actors, helpers, and ghost state
- `Snapshots.sol`: before/after state capture used by properties
- `Properties.sol`: global and function-specific invariants
- `handlers/`: protocol actions exposed to the fuzzers
- `harness/`: (optional) harness contracts that inherit from target contracts to expose private/internal state needed by properties
- `utils/`: shared helper libraries, assertions, clamping logic, math helpers, deploy helpers, logging, and mocks
- `FuzzTester.sol`: main Echidna/Medusa fuzzing entry point
- `FoundryTester.sol`: Foundry harness for quick debugging and local repros

## Inheritance Chain

```
Base (is StringUtils, Clamp, Deployer, Math)
        └─► Snapshots (is Base)
              └─► Properties (is PropertiesAsserts, Snapshots)
                    └─► <Contract>Handler (is Properties)   — one per target contract
                          └─► Handlers (is <all handlers>)  — aggregator + actor switching
                                ├─► FuzzTester (is Handlers)       — Echidna/Medusa entry point
                                └─► FoundryTester (is Test, Handlers) — Foundry quick debug/PoC entry point
```

## Related Paths Outside This Directory

- `../../fizz_data/`: extracted ABI inventory, entry-point selection, protocol-understanding notes, corpora, logs, and coverage outputs
- `../../echidna.yaml`: Echidna config
- `../../medusa.json`: Medusa config

## How To Run

From `staking-contracts/`:

```bash
FOUNDRY_PROFILE=fuzz forge build
FOUNDRY_PROFILE=fuzz forge test --match-contract FoundryTester
FOUNDRY_PROFILE=fuzz echidna . --contract FuzzTester --config echidna.yaml
FOUNDRY_PROFILE=fuzz medusa fuzz --config medusa.json
slither . --exclude-dependencies --filter-paths 'node_modules|artifacts|cache|out|test'
```

The committed configs disable embedded Slither pre-passes for Echidna and
Medusa. Run standalone Slither as the static-analysis gate.

## How To Read The Suite

Recommended order:

1. `README.md`
2. `Base.sol`
3. `handlers/Handlers.sol`
4. individual handler files under `handlers/`
5. `Snapshots.sol`
6. `Properties.sol`
7. `harness/` (if present) — to understand what private/internal state is exposed and why
8. `utils/` when you need to understand helper behavior or mocks
9. `FuzzTester.sol`
10. `FoundryTester.sol`

## ABI repair and reachability

The fixture wires the module as the queue's allowlisted funder and the router as
its accounting/report-time source. Beacon deposits use module-derived withdrawal
credentials and reserve unfunded queue demand. Reports use the cumulative appeared
validator count, cumulative received ETH, and a strictly increasing reference time;
large loss reports use a guardian override. Funding moves real module buffer ETH;
finalization sends no ETH and only selects funded requests older than the report.
The removed refund endpoints are no longer exposed.

`reachabilityCounters()` exposes success-only ghost counters for the handlers.
No counter increments on a precondition return or revert. Claim ghosts measure the
recipient's actual ETH balance increase, and inflows count only successful router
deposits, never `vm.deal` itself. This fixture has one validator module and no LST
modules, so the LST contribution to the pooled backing identity is zero.

```bash
FOUNDRY_PROFILE=fuzz ~/.foundry/bin/forge test --match-test test_sequence -vv
FOUNDRY_PROFILE=fuzz ~/.foundry/bin/forge test --match-test testFuzz_reachability
```

The first command prints counters after a complete deposit/report/request/fund/
report/finalize/claim sequence; the second fuzzes that lifecycle and requires every
path to succeed. The pooled identity and no-over-claim are checked after each
accounting transition. Existing properties are also checked in a separate pending
request sequence so an all-claimed endpoint cannot hide an intermediate failure.
