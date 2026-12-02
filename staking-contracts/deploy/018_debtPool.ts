import {DeployFunction} from "hardhat-deploy/types";
import Ship from "../utils/ship";
import {
  DebtPool__factory,
  FeeController__factory,
  StakingRouter__factory,
  StToken__factory,
  WstToken__factory,
} from "../types";
import {resolveGovernanceAddress} from "../helpers/governance";
import {waitForMined} from "../helpers/moduleDeployment";

/**
 * Deploys the DebtPool contract for Merkle tree debt distribution.
 * Updates FeeController.setRecipients() to include DebtPool address.
 */
const func: DeployFunction = async hre => {
  const ship = await Ship.init(hre);
  const {deploy, connect, accounts} = ship;

  const gov = await resolveGovernanceAddress(hre, ship);
  const admin = gov; // Constructor admin is the signer; 015 moves DebtPool ADMIN (createDistribution) and GOV to the timelock

  // StakingRouter is the caller of receiveStETHAndUnwrap, so it holds FEE_CONTROLLER.
  const stakingRouterDeployment = await ship.get(StakingRouter__factory);

  const stTokenDeployment = await ship.get(StToken__factory);
  const stTokenAddress = stTokenDeployment.address;

  const wstTokenDeployment = await ship.get(WstToken__factory);
  const wstTokenAddress = wstTokenDeployment.address;

  const {contract: debtPool} = await deploy(DebtPool__factory, {
    from: accounts.deployer,
    args: [stTokenAddress, wstTokenAddress, gov, admin, stakingRouterDeployment.address],
    log: true,
  });

  // Update FeeController.setRecipients() to wire in DebtPool address
  const feeController = await connect(FeeController__factory);
  const debtPoolAddress = debtPool.target as string;
  const currentDebtPool = await feeController.debtPool();
  if (currentDebtPool.toLowerCase() !== debtPoolAddress.toLowerCase()) {
    // Read current recipients
    const currentRecipients = await feeController.getRecipients();
    const treasury = currentRecipients[0];
    const operator = currentRecipients[1];
    const referralRegistry = await feeController.referralRegistry();

    console.log("  Updating FeeController recipients to include DebtPool...");
    const govSigner = accounts.multiSig ?? accounts.deployer;
    await waitForMined(
      feeController
        .connect(govSigner)
        .setRecipients(treasury, operator, referralRegistry, debtPoolAddress),
    );
    console.log(`  FeeController debtPool recipient set to ${debtPoolAddress}`);
  } else {
    console.log(`  FeeController debtPool recipient already set to ${debtPoolAddress}`);
  }

  const wiredDebtPool = await feeController.debtPool();
  if (wiredDebtPool.toLowerCase() !== debtPoolAddress.toLowerCase()) {
    throw new Error(
      `FeeController.debtPool() assertion failed: got ${wiredDebtPool}, expected ${debtPoolAddress}`,
    );
  }

  console.log(`  DebtPool deployed at: ${debtPoolAddress}`);
};

export default func;
func.tags = ["modular-staking", "debtPool"];
func.dependencies = ["feeController", "stToken", "wstToken", "referralRegistry", "staking-router"];
