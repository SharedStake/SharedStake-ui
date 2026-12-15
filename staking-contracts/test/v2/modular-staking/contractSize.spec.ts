import hre from "hardhat";
import {expect} from "chai";

// EIP-170: runtime bytecode above 24,576 bytes cannot be deployed on mainnet.
// contractSizer only reports; this test fails the suite before a deploy would.
const EIP170_LIMIT = 24_576;
const NEAR_LIMIT = [
  "StakingRouter",
  "ValidatorModule",
  "WithdrawalQueueV2",
  "StakingCore",
  "OracleAdapter",
  "QuorumOracleAdapter",
];

describe("contract size (EIP-170)", () => {
  for (const name of NEAR_LIMIT) {
    it(`${name} runtime bytecode fits under ${EIP170_LIMIT} bytes`, async () => {
      const artifact = await hre.artifacts.readArtifact(name);
      const size = (artifact.deployedBytecode.length - 2) / 2;
      expect(size, `${name} is ${size} bytes`).to.be.lte(EIP170_LIMIT);
    });
  }
});
