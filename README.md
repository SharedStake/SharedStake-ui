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

`www.sharedstake.org` (the primary host; the apex, `app.` and `www.app.` redirect to it with a 308) is served by Caddy on the operator's Hetzner host from `/srv/sharedstake`. Nothing is built there: `.github/workflows/pages.yml` builds on every push to `main` (then `scripts/pages-spa-routes.mjs` writes an `index.html` for each route and `404.html`, so history-mode deep links load), and a 10-minute timer on the host (`sharedstake-sync`) copies the newest successful `github-pages` artifact into place. GitHub Pages keeps the same build with the custom domain set (`public/CNAME` mirrors it) as a rollback: point DNS at the Pages IPs and it serves once GitHub issues the certificate. `amplify.yml` and `public/_redirects` stay only for an Amplify rollback.

## Production Status

### V2 Modular Staking (current)
✅ Contracts: StakingRouter + StakingCore + StToken + WstToken + WithdrawalQueueV2 + FeeController + DebtPool + sgethV1Claim + VoteEscrowV2 + governance
✅ Internal security audit baseline complete — contract tests and Foundry invariants passing
✅ Full frontend: Stake / Wrap / Withdraw / Lock / Governance panels at `/v2`
✅ Referral service backend skeleton (services/referral-service/)
✅ Security dependencies updated
✅ CI/CD configured
✅ Deployment scripts ready
✅ Documentation complete
⏳ Deploy to testnet
⏳ External audit
