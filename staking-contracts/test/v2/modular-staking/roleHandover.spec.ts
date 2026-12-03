import {expect} from "chai";
import {getAddress, ZeroAddress} from "ethers";
import {
  envValue,
  preflightEnv,
  requiredEnvAddress,
  validateGuardian,
  validateKeeper,
} from "../../../helpers/roleHandover";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const D = "0x4444444444444444444444444444444444444444";
const E = "0x5555555555555555555555555555555555555555";
const base = {guardian: A, deployer: B, timelock: C, keeper: D, isLocal: false};
const withCode = async () => "0x6001";
const noCode = async () => "0x";

describe("roleHandover helper", () => {
  it("treats blank and whitespace env as missing", () => {
    expect(envValue(["X"], {X: "   "})).to.eq(undefined);
    expect(envValue(["X", "Y"], {X: "", Y: " 0xabc "})).to.eq("0xabc");
    expect(() => requiredEnvAddress(["X"], "Thing", {X: "  "})).to.throw(/Thing required/);
    expect(() => requiredEnvAddress(["X"], "Thing", {})).to.throw(/Thing required/);
  });

  it("rejects bad addresses and checksums good ones, trimmed", () => {
    expect(() => requiredEnvAddress(["X"], "Thing", {X: "0x123"})).to.throw(/not a valid address/);
    expect(requiredEnvAddress(["X"], "Thing", {X: `  ${A.toUpperCase().replace("0X", "0x")} `})).to.eq(getAddress(A));
  });

  it("preflight needs both guardian and keeper", () => {
    expect(() => preflightEnv({V2_NODE_OPERATOR_ADDRESS: D})).to.throw(/Guardian/);
    expect(() => preflightEnv({GUARDIAN_MULTISIG: A})).to.throw(/keeper/);
    expect(preflightEnv({V2_GUARDIAN_ADDRESS: A, NODE_OPERATOR_ADDRESS: D})).to.deep.eq({
      guardian: getAddress(A),
      keeper: getAddress(D),
    });
  });

  it("guardian validation", async () => {
    expect(await validateGuardian({...base, getCode: withCode})).to.eq(getAddress(A));
    for (const [g, re] of [
      [ZeroAddress, /zero/],
      [B, /deployer/],
      [C, /timelock/],
      [D, /keeper/],
      ["0xnope", /not a valid/],
    ] as const) {
      let err: any;
      try {
        await validateGuardian({...base, guardian: g, getCode: withCode});
      } catch (e) {
        err = e;
      }
      expect(err?.message, g).to.match(re);
    }
    let err: any;
    try {
      await validateGuardian({...base, getCode: noCode});
    } catch (e) {
      err = e;
    }
    expect(err?.message).to.match(/no code/);
    // local network: EOA allowed
    expect(await validateGuardian({...base, isLocal: true, getCode: noCode})).to.eq(getAddress(A));
  });

  it("guardian must not be the signer", async () => {
    let err: any;
    try {
      await validateGuardian({...base, signer: A, getCode: withCode});
    } catch (e) {
      err = e;
    }
    expect(err?.message).to.match(/signer/);
  });

  it("keeper validation", () => {
    const k = {keeper: D, deployer: B, signer: B, timelock: C, guardian: A, isLocal: false};
    expect(validateKeeper(k)).to.eq(getAddress(D));
    for (const [o, re] of [
      [{keeper: ZeroAddress}, /zero/],
      [{keeper: C}, /timelock/],
      [{keeper: A}, /guardian/],
      [{keeper: B}, /deployer/],
      [{keeper: E, signer: E}, /signer/],
    ] as const) {
      expect(() => validateKeeper({...k, ...o}), JSON.stringify(o)).to.throw(re);
    }
    expect(validateKeeper({...k, keeper: B, isLocal: true})).to.eq(getAddress(B));
  });

  it("preflight rejects guardian == keeper", () => {
    expect(() => preflightEnv({GUARDIAN_MULTISIG: A, V2_NODE_OPERATOR_ADDRESS: A})).to.throw(/differ/);
  });
});
