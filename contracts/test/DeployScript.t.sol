// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployTier2} from "../script/DeployTier2.s.sol";

contract DeployScriptTest is Test {
    function setUp() public {
        vm.setEnv("ORACLE_SIGNER_A", vm.toString(makeAddr("a")));
        vm.setEnv("ORACLE_SIGNER_B", vm.toString(makeAddr("b")));
        vm.setEnv("TIMELOCK_PROPOSER", vm.toString(makeAddr("multisig")));
        vm.setEnv("FEE_RECIPIENT", vm.toString(makeAddr("fees")));
        vm.setEnv("WINDOW_KEEPER", vm.toString(makeAddr("keeper")));
    }

    function test_refuses_other_chains() public {
        vm.chainId(1);
        DeployTier2 s = new DeployTier2();
        vm.expectRevert(bytes("chains 99801/99901/46630 only"));
        s.run();
    }

    /// one test so the process-wide env changes run in order
    function test_mainnet_guards() public {
        vm.chainId(99901);
        DeployTier2 s = new DeployTier2();
        vm.setEnv("CONFIRM_MAINNET", "0");
        vm.expectRevert(bytes("set CONFIRM_MAINNET=99901"));
        s.run();
        vm.setEnv("CONFIRM_MAINNET", "99901");
        vm.expectRevert(bytes("USDC_ADDRESS required on mainnet"));
        s.run();
        vm.setEnv("CONFIRM_MAINNET", "0");
    }

    function test_testnet_deploys() public {
        vm.chainId(99801);
        new DeployTier2().run();
    }

    /// test-only Orbit testnet (docs/TESTNET.md): deploys with the stand-in USDC, no mainnet flag
    function test_test_only_chain_deploys() public {
        vm.chainId(46630);
        new DeployTier2().run();
    }
}

import {DeployToken} from "../script/DeployToken.s.sol";
import {Base} from "./Base.t.sol";

contract DeployTokenScriptTest is Base {
    function test_token_suite_deploys_on_testnet() public {
        vm.chainId(99801);
        vm.setEnv("USDC_ADDRESS", vm.toString(address(usdc)));
        vm.setEnv("ELYSIUM_ENGINE", vm.toString(address(engine)));
        vm.setEnv("CLBR_TREASURY", vm.toString(makeAddr("treasury")));
        vm.setEnv("CLBR_SUPPLY", "1000000000000000000000000000");
        vm.setEnv("OPS_INSURANCE", vm.toString(makeAddr("ops")));
        vm.setEnv("PROMOTION_ADMIN", vm.toString(makeAddr("multisig")));
        vm.setEnv("SWAP_ROUTER", vm.toString(makeAddr("router")));
        vm.setEnv("BUYBACK_KEEPER", vm.toString(makeAddr("bk")));
        vm.setEnv("STAKING_TIER_MIN", "1000000000000000000000,10000000000000000000000");
        vm.setEnv("STAKING_TIER_DISCOUNT_BPS", "1000,2500");
        new DeployToken().run();
        vm.chainId(46630); // test-only Orbit testnet
        new DeployToken().run();
        DeployToken other = new DeployToken();
        vm.chainId(1);
        vm.expectRevert(bytes("chains 99801/99901/46630 only"));
        other.run();
    }
}
