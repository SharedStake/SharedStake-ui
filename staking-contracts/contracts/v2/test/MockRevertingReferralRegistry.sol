// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

/// @notice Test-only referral registry whose fee-share hooks can be made to revert,
///         used to prove the router survives a hostile or broken registry.
contract MockRevertingReferralRegistry {
    bool public viewReverts;
    uint256 public referredEth = 1 ether;

    function setViewReverts(bool v) external {
        viewReverts = v;
    }

    function recordDeposit(address, address, uint256, uint256) external {}

    function depositReferralFeeShares(uint256) external pure {
        revert("registry down");
    }

    function totalReferredEth() external view returns (uint256) {
        require(!viewReverts, "registry view down");
        return referredEth;
    }
}
