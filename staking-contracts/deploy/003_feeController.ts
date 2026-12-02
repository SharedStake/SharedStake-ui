import {DeployFunction} from "hardhat-deploy/types";
import Ship from "../utils/ship";
import {FeeController__factory} from "../types";
import {resolveGovernanceAddress, resolveOperatorAddress} from "../helpers/governance";

const func: DeployFunction = async hre => {
  const ship = await Ship.init(hre);
  const {deploy, accounts} = ship;

  const gov = await resolveGovernanceAddress(hre, ship);
  const treasury = gov; // governance recipient (multisig when configured)
  // Local networks use a distinct operator so treasury and operator balances can be told apart.
  // Single-key runs (DEPLOY_SINGLE_KEY, localhost/sepolia/mainnet) have no alice: use the configured operator.
  const localOperator = hre.network.tags.hardhat || hre.network.name === "localhost" ? accounts.alice : undefined;
  const operator = localOperator ? localOperator.address : resolveOperatorAddress(hre, gov);
  const referralRegistry = hre.ethers.ZeroAddress; // no referral registry on local
  const debtPool = hre.ethers.ZeroAddress; // bootstrapped here; deploy/018_debtPool rewires after DebtPool deployment
  const feeBps = 1000; // 10% total protocol fee
  const treasurySplitBps = 5000; // 50% to treasury
  const operatorSplitBps = 5000; // 50% to operator
  const debtPoolSplitBps = 0; // 0% to debtPool (to be configured after DebtPool deployment)

  await deploy(FeeController__factory, {
    from: accounts.deployer,
    args: [
      gov,
      treasury,
      operator,
      referralRegistry,
      debtPool,
      feeBps,
      treasurySplitBps,
      operatorSplitBps,
      debtPoolSplitBps,
    ],
    log: true,
  });
};

export default func;
func.tags = ["modular-staking", "feeController"];
