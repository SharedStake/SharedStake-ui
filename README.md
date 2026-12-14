# SharedStake V2

## Quick Start
```bash
# Deploy contracts
./scripts/deploy.sh contracts

# Deploy services
./scripts/deploy.sh services

# Backup database
./scripts/deploy.sh backup
```

## Environment
Copy `.env.production.example` to `.env.production` and fill in required values.

## Documentation
- [Infrastructure Documentation](INFRASTRUCTURE.md) - Architecture, security, backup strategy
- [Operational Runbook](RUNBOOK.md) - Common procedures, troubleshooting, emergency response

## Hosting

`www.sharedstake.org` (the primary host; the apex redirects to it) is served by GitHub Pages: `.github/workflows/pages.yml` builds on every push to `main`, then `scripts/pages-spa-routes.mjs` writes an `index.html` for each route (and `404.html`) so history-mode deep links load. The custom domain is set in the repo's Pages settings (`public/CNAME` mirrors it). `app.sharedstake.org` redirects to `www.sharedstake.org`. `amplify.yml` and `public/_redirects` stay only for an Amplify rollback; Pages ignores them.

## Production Status

### V2 Modular Staking (current)
✅ Contracts: StakingRouter + StakingCore + StToken + WstToken + WithdrawalQueueV2 + FeeController + DebtPool + VoteEscrowV2 + governance
✅ 6-pass internal security audit complete — 398 contract tests passing, 7 Foundry invariants passing
✅ Full frontend: Stake / Wrap / Withdraw / Lock / Governance panels at `/v2`
✅ Referral service backend skeleton (services/referral-service/)
✅ Security dependencies updated
✅ CI/CD configured
✅ Deployment scripts ready
✅ Documentation complete
⏳ Deploy to testnet
⏳ External audit