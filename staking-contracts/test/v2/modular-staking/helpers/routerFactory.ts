import {ethers} from "hardhat";

/** StakingRouter links the external library StakingRouterFees; OZ upgrades must be told to allow it. */
export const ROUTER_UNSAFE = {unsafeAllow: ["external-library-linking" as const]};

/** Deploys StakingRouterFees and returns a StakingRouter factory linked to it. */
export async function routerFactory(signer?: any) {
  const lib = await (await ethers.getContractFactory("StakingRouterFees", signer)).deploy();
  await lib.waitForDeployment();
  return ethers.getContractFactory("StakingRouter", {signer, libraries: {StakingRouterFees: await lib.getAddress()}});
}
