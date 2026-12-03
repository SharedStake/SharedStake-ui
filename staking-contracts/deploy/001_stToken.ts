import {DeployFunction} from "hardhat-deploy/types";
import Ship from "../utils/ship";
import {StToken__factory} from "../types";
import {isLocalNetwork} from "../helpers/governance";
import {preflightEnv} from "../helpers/roleHandover";

const func: DeployFunction = async hre => {
  // Fail before the first transaction if the handover env (guardian, keeper) is incomplete; 015 checks again.
  if (!isLocalNetwork(hre)) preflightEnv();
  const {deploy, accounts} = await Ship.init(hre);

  await deploy(StToken__factory, {
    from: accounts.deployer,
    log: true,
  });
};

export default func;
func.tags = ["modular-staking", "stToken"];
