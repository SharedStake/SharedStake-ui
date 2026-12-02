import {ethers} from "hardhat";
import {expect} from "chai";
import {parseEther} from "ethers";
import {SignerWithAddress} from "@nomicfoundation/hardhat-ethers/signers";

describe("QuorumOracleAdapter", () => {
  const ORACLE_ROLE = ethers.keccak256(ethers.toUtf8Bytes("ORACLE"));
  const SUBMITTER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("SUBMITTER"));

  let deployer: SignerWithAddress;
  let gov: SignerWithAddress;
  let submitter1: SignerWithAddress;
  let submitter2: SignerWithAddress;
  let submitter3: SignerWithAddress;
  let outsider: SignerWithAddress;

  let stToken: any;
  let stakingCore: any;
  let quorumAdapter: any;

  const abi = ethers.AbiCoder.defaultAbiCoder();
  const BASELINE = parseEther("32");

  async function reportHash(validators: bigint, balance: bigint, reportTimestamp: bigint): Promise<string> {
    const nonce: bigint = await quorumAdapter.voteNonce();
    return ethers.keccak256(
      abi.encode(["uint256", "uint256", "uint256", "uint256", "uint256"], [nonce, validators, balance, 0n, reportTimestamp]),
    );
  }

  async function latestTimestamp(): Promise<bigint> {
    const block = await ethers.provider.getBlock("latest");
    return BigInt(block!.timestamp) - 30n; // beacon slot timestamps are always in the past (MIN_REPORT_TIMESTAMP_AGE = 12s)
  }

  beforeEach(async () => {
    [deployer, gov, submitter1, submitter2, submitter3, outsider] = await ethers.getSigners();

    const StToken = await ethers.getContractFactory("StToken");
    stToken = await StToken.deploy();

    const StakingCore = await ethers.getContractFactory("StakingCore");
    stakingCore = await StakingCore.deploy(stToken.target, gov.address);

    const QuorumOracleAdapter = await ethers.getContractFactory("QuorumOracleAdapter");
    quorumAdapter = await QuorumOracleAdapter.deploy(stakingCore.target, gov.address, 2);

    await stToken.addMinter(stakingCore.target);
    await stakingCore.connect(gov).grantRole(ORACLE_ROLE, quorumAdapter.target);
    await stakingCore.connect(gov).submit(gov.address, {value: BASELINE});
    await stakingCore.connect(gov).notifyBeaconDeposit(BASELINE);

    await quorumAdapter.connect(gov).addSubmitter(submitter1.address);
    await quorumAdapter.connect(gov).addSubmitter(submitter2.address);
    await quorumAdapter.connect(gov).addSubmitter(submitter3.address);
    await quorumAdapter.connect(gov).setMinReportInterval(0);
  });

  it("finalizes on quorum and forwards exactly once", async () => {
    const ts = await latestTimestamp();
    const validators = 1n;
    const balance = parseEther("32");
    const hash = await reportHash(validators, balance, ts);

    await expect(quorumAdapter.connect(submitter1).submitReport(validators, balance, 0, ts))
      .to.emit(quorumAdapter, "VoteSubmitted")
      .withArgs(hash, submitter1.address, validators, balance, ts, 1n, 2n);

    expect(await stakingCore.beaconBalance()).to.equal(BASELINE);
    expect(await quorumAdapter.reportFinalized(hash)).to.equal(false);

    await expect(quorumAdapter.connect(submitter2).submitReport(validators, balance, 0, ts))
      .to.emit(quorumAdapter, "ReportFinalized")
      .withArgs(hash, validators, balance, ts, 2n);

    expect(await stakingCore.beaconValidators()).to.equal(validators);
    expect(await stakingCore.beaconBalance()).to.equal(balance);
    expect(await quorumAdapter.reportFinalized(hash)).to.equal(true);

    const beaconReports = await stakingCore.queryFilter(stakingCore.filters.BeaconReported());
    expect(beaconReports.length).to.equal(1);

    await expect(quorumAdapter.connect(submitter3).submitReport(validators, balance, 0, ts)).to.be.revertedWithCustomError(
      quorumAdapter,
      "ReportAlreadyFinalized",
    );
  });

  it("rejects duplicate vote from the same submitter for the same payload", async () => {
    const ts = await latestTimestamp();
    const validators = 1n;
    const balance = parseEther("32");

    await quorumAdapter.connect(submitter1).submitReport(validators, balance, 0, ts);

    await expect(quorumAdapter.connect(submitter1).submitReport(validators, balance, 0, ts)).to.be.revertedWithCustomError(
      quorumAdapter,
      "DuplicateVote",
    );
  });

  it("does not finalize before quorum", async () => {
    await quorumAdapter.connect(gov).setQuorum(3);

    const ts = await latestTimestamp();
    const validators = 1n;
    const balance = parseEther("32");
    const hash = await reportHash(validators, balance, ts);

    await quorumAdapter.connect(submitter1).submitReport(validators, balance, 0, ts);
    await quorumAdapter.connect(submitter2).submitReport(validators, balance, 0, ts);

    expect(await quorumAdapter.reportVotes(hash)).to.equal(2n);
    expect(await quorumAdapter.reportFinalized(hash)).to.equal(false);
    expect(await stakingCore.beaconBalance()).to.equal(BASELINE);
    expect(await stakingCore.beaconValidators()).to.equal(0n);
  });

  it("rejects stale reports on quorum finalization", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);

    const nowTs = await latestTimestamp();
    const staleTimestamp = nowTs - BigInt(7 * 60 * 60);

    await expect(
      quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, staleTimestamp),
    ).to.be.revertedWithCustomError(quorumAdapter, "StaleReport");
  });

  it("does not record votes for stale payloads", async () => {
    const nowTs = await latestTimestamp();
    const staleTimestamp = nowTs - BigInt(7 * 60 * 60);
    const balance = parseEther("32");
    const hash = await reportHash(1n, balance, staleTimestamp);

    await expect(
      quorumAdapter.connect(submitter1).submitReport(1, balance, 0, staleTimestamp),
    ).to.be.revertedWithCustomError(quorumAdapter, "StaleReport");
    expect(await quorumAdapter.reportVotes(hash)).to.equal(0n);
  });

  it("rejects future-dated reports on quorum finalization", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);

    const nowTs = await latestTimestamp();
    const futureTimestamp = nowTs + BigInt(60 * 60);

    await expect(
      quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, futureTimestamp),
    ).to.be.revertedWithCustomError(quorumAdapter, "FutureReportTimestamp");

    expect(await stakingCore.beaconBalance()).to.equal(BASELINE);
    expect(await stakingCore.beaconValidators()).to.equal(0n);
  });

  it("rejects impossible report tuple (0 validators with non-zero balance)", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);
    await expect(
      quorumAdapter.connect(submitter1).submitReport(0, parseEther("1"), 0, await latestTimestamp()),
    ).to.be.revertedWithCustomError(quorumAdapter, "InvalidBeaconReportTuple");
  });

  it("enforces upward drift guard", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);

    await quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, await latestTimestamp());

    await expect(
      quorumAdapter.connect(submitter2).submitReport(1, parseEther("36"), 0, await latestTimestamp()),
    ).to.be.revertedWithCustomError(quorumAdapter, "BalanceDriftTooHigh");

    expect(await stakingCore.beaconBalance()).to.equal(parseEther("32"));
  });

  it("no longer applies a slash guard at the adapter (net-loss cap lives in the router)", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);

    await quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, await latestTimestamp());
    await quorumAdapter.connect(submitter2).submitReport(1, parseEther("30"), 0, await latestTimestamp());

    expect(await stakingCore.beaconBalance()).to.equal(parseEther("30"));
  });

  it("enforces submitter and gov permissions", async () => {
    await expect(quorumAdapter.connect(outsider).addSubmitter(outsider.address)).to.be.reverted;
    await expect(quorumAdapter.connect(outsider).removeSubmitter(submitter1.address)).to.be.reverted;
    await expect(quorumAdapter.connect(outsider).setQuorum(1)).to.be.reverted;
    await expect(quorumAdapter.connect(outsider).submitReport(1, parseEther("32"), 0, await latestTimestamp())).to.be
      .reverted;
  });

  it("keeps submitterCount synchronized through inherited role APIs", async () => {
    expect(await quorumAdapter.submitterCount()).to.equal(3n);

    await expect(quorumAdapter.connect(gov).grantRole(SUBMITTER_ROLE, outsider.address))
      .to.emit(quorumAdapter, "SubmitterAdded")
      .withArgs(outsider.address);
    expect(await quorumAdapter.submitterCount()).to.equal(4n);

    await quorumAdapter.connect(gov).grantRole(SUBMITTER_ROLE, outsider.address);
    expect(await quorumAdapter.submitterCount()).to.equal(4n);

    await expect(quorumAdapter.connect(gov).revokeRole(SUBMITTER_ROLE, outsider.address))
      .to.emit(quorumAdapter, "SubmitterRemoved")
      .withArgs(outsider.address);
    expect(await quorumAdapter.submitterCount()).to.equal(3n);

    await expect(quorumAdapter.connect(submitter3).renounceRole(SUBMITTER_ROLE, submitter3.address))
      .to.emit(quorumAdapter, "SubmitterRemoved")
      .withArgs(submitter3.address);
    expect(await quorumAdapter.submitterCount()).to.equal(2n);
  });

  it("prevents direct inherited role removal from making quorum unreachable", async () => {
    expect(await quorumAdapter.submitterCount()).to.equal(3n);

    await expect(quorumAdapter.connect(gov).revokeRole(SUBMITTER_ROLE, submitter1.address))
      .to.emit(quorumAdapter, "SubmitterRemoved")
      .withArgs(submitter1.address);
    expect(await quorumAdapter.submitterCount()).to.equal(2n);

    await expect(quorumAdapter.connect(gov).revokeRole(SUBMITTER_ROLE, submitter2.address))
      .to.be.revertedWithCustomError(quorumAdapter, "InvalidQuorum")
      .withArgs(2n, 1n);
    expect(await quorumAdapter.hasRole(SUBMITTER_ROLE, submitter2.address)).to.equal(true);
    expect(await quorumAdapter.submitterCount()).to.equal(2n);

    await expect(quorumAdapter.connect(submitter2).renounceRole(SUBMITTER_ROLE, submitter2.address))
      .to.be.revertedWithCustomError(quorumAdapter, "InvalidQuorum")
      .withArgs(2n, 1n);
    expect(await quorumAdapter.hasRole(SUBMITTER_ROLE, submitter2.address)).to.equal(true);
    expect(await quorumAdapter.submitterCount()).to.equal(2n);
  });

  it("rejects non-monotonic report timestamps once a report is finalized", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);
    const ts = await latestTimestamp();

    await quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, ts);
    await expect(
      quorumAdapter.connect(submitter2).submitReport(1, parseEther("32.1"), 0, ts),
    ).to.be.revertedWithCustomError(quorumAdapter, "NonMonotonicReportTimestamp");
  });

  it("rejects reports that arrive too frequently when cadence gating is enabled", async () => {
    await quorumAdapter.connect(gov).setQuorum(1);
    await quorumAdapter.connect(gov).setMinReportInterval(3600);

    const firstTs = await latestTimestamp();
    await quorumAdapter.connect(submitter1).submitReport(1, parseEther("32"), 0, firstTs);

    const secondTs = firstTs + 1n;
    await expect(
      quorumAdapter.connect(submitter2).submitReport(1, parseEther("32"), 0, secondTs),
    ).to.be.revertedWithCustomError(quorumAdapter, "ReportTooFrequent");
  });
});
