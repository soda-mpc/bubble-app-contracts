// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {ERC7984Mock} from "../contracts/tests/ERC7984Mock.sol";
import {ERC7984ERC20WrapperDisclosureMock} from "../contracts/tests/ERC7984ERC20WrapperDisclosureMock.sol";
import {ERC7984ReceiverMock} from "../contracts/tests/ERC7984ReceiverMock.sol";
import {BlockableERC20} from "../contracts/tests/BlockableERC20.sol";
import {BubbleTestBase, MockGCACL, MockGCHandler} from "./mocks/BubbleHostMocks.sol";

/// @notice Stateful handler driving ERC7984Mock across actors, operators, and receiver hooks.
contract ERC7984CoreHandler is BubbleTestBase {
    ERC7984Mock public immutable token;
    ERC7984ReceiverMock public immutable receiver;
    address[] public actors;

    constructor(ERC7984Mock token_, ERC7984ReceiverMock receiver_, MockGCACL acl_, MockGCHandler handler_) {
        token = token_;
        receiver = receiver_;
        acl = acl_;
        handler = handler_;

        actors.push(address(0x1001));
        actors.push(address(0x1002));
        actors.push(address(0x1003));
        actors.push(address(0x1004));
        actors.push(address(receiver_));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function _actor(uint256 seed) private view returns (address) {
        return actors[seed % actors.length];
    }

    function _eoa(uint256 seed) private view returns (address) {
        return actors[seed % (actors.length - 1)];
    }

    function mint(uint256 toSeed, uint96 amt) external {
        address to = _actor(toSeed);
        token.mint(to, amt);
    }

    function burn(uint256 fromSeed, uint96 amt) external {
        address from = _actor(fromSeed);
        token.burn(from, amt);
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint96 amt) external {
        address from = _eoa(fromSeed);
        address to = _actor(toSeed);
        (bytes32 h, bytes memory d) = _onchainInput(from, amt);
        vm.prank(from);
        token.confidentialTransfer(to, h, d);
    }

    function setOperatorAndTransferFrom(uint256 holderSeed, uint256 opSeed, uint256 toSeed, uint96 amt) external {
        address holder = _eoa(holderSeed);
        address op = _eoa(opSeed);
        if (holder == op) op = actors[(holderSeed + 1) % (actors.length - 1)];
        address to = _actor(toSeed);

        vm.prank(holder);
        token.setOperator(op, uint48(block.timestamp + 100));

        (bytes32 h, bytes memory d) = _onchainInput(op, amt);
        vm.prank(op);
        token.confidentialTransferFrom(holder, to, h, d);
    }

    function transferAndCall(uint256 fromSeed, uint8 modeSeed, uint256 sinkSeed, uint96 amt) external {
        address from = _eoa(fromSeed);
        uint8 m = modeSeed % 4;
        if (m == 0) {
            receiver.setMode(ERC7984ReceiverMock.Mode.Accept);
        } else if (m == 1) {
            receiver.setMode(ERC7984ReceiverMock.Mode.Reject);
        } else if (m == 2) {
            receiver.setMode(ERC7984ReceiverMock.Mode.RejectZero);
        } else {
            receiver.setMode(ERC7984ReceiverMock.Mode.SpendAllAndReject);
            receiver.setSink(_eoa(sinkSeed));
        }

        (bytes32 h, bytes memory d) = _onchainInput(from, amt);
        vm.prank(from);
        token.confidentialTransferAndCall(address(receiver), h, d, "");
    }
}

/// @notice Stateful invariant tests for core ERC-7984 supply conservation and GCACL handle permissions.
contract ERC7984CoreInvariantTest is BubbleTestBase {
    ERC7984Mock private token;
    ERC7984ReceiverMock private receiver;
    ERC7984CoreHandler private coreHandler;
    address[] private _targets;

    function setUp() external {
        _installBubbleMocks();
        token = new ERC7984Mock("Invariant Token", "cINV", "");
        receiver = new ERC7984ReceiverMock();
        coreHandler = new ERC7984CoreHandler(token, receiver, acl, handler);
        _targets.push(address(coreHandler));
    }

    function targetContracts() public view returns (address[] memory) {
        return _targets;
    }

    function invariant_supplyEqualsSumOfAllBalances() external view {
        uint256 sum = 0;
        uint256 n = coreHandler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            sum += _pt(token.confidentialBalanceOf(coreHandler.actors(i)));
        }
        require(sum == _pt(token.confidentialTotalSupply()), "supply != sum(balances)");
    }

    function invariant_writtenBalancesPermittedToHolderAndToken() external view {
        uint256 n = coreHandler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            address actor = coreHandler.actors(i);
            bytes32 bal = token.confidentialBalanceOf(actor);
            if (bal != bytes32(0)) {
                require(acl.isPermittedPersistent(uint256(bal), actor), "holder missing balance permit");
                require(acl.isPermittedPersistent(uint256(bal), address(token)), "token missing balance permit");
            }
        }
    }

    function invariant_totalSupplyPermittedToToken() external view {
        bytes32 supply = token.confidentialTotalSupply();
        require(supply != bytes32(0), "supply handle zero");
        require(acl.isPermittedPersistent(uint256(supply), address(token)), "token missing supply permit");
    }
}

/// @notice Stateful handler driving ERC7984ERC20WrapperDisclosureMock across wrap, transfer, unwrap, finalize,
///         blocklist parking, and claiming.
contract ERC7984WrapperHandler is BubbleTestBase {
    BlockableERC20 public immutable underlying;
    ERC7984ERC20WrapperDisclosureMock public immutable wrapper;
    address[] public actors;

    bytes32[] public pendingUnwraps;
    bytes32[] public parkedUnwraps;
    uint256 public ghostPendingUnwrapPlaintext;

    constructor(
        BlockableERC20 underlying_,
        ERC7984ERC20WrapperDisclosureMock wrapper_,
        MockGCACL acl_,
        MockGCHandler handler_
    ) {
        underlying = underlying_;
        wrapper = wrapper_;
        acl = acl_;
        handler = handler_;

        actors.push(address(0x2001));
        actors.push(address(0x2002));
        actors.push(address(0x2003));
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function _actor(uint256 seed) private view returns (address) {
        return actors[seed % actors.length];
    }

    function wrap(uint256 callerSeed, uint256 toSeed, uint96 amt) external {
        if (amt == 0) amt = 1;
        address caller = _actor(callerSeed);
        if (underlying.blocked(caller)) return;
        address to = _actor(toSeed);

        underlying.mint(caller, amt);
        vm.startPrank(caller);
        underlying.approve(address(wrapper), amt);
        wrapper.wrap(to, amt);
        vm.stopPrank();
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint96 amt) external {
        address from = _actor(fromSeed);
        address to = _actor(toSeed);
        (bytes32 h, bytes memory d) = _onchainInput(from, amt);
        vm.prank(from);
        wrapper.confidentialTransfer(to, h, d);
    }

    function unwrap(uint256 fromSeed, uint256 toSeed, uint96 amt) external {
        address from = _actor(fromSeed);
        address to = _actor(toSeed);
        (bytes32 h, bytes memory d) = _onchainInput(from, amt);

        vm.prank(from);
        bytes32 reqId = wrapper.unwrap(from, to, h, d);
        uint256 burntPt = _pt(wrapper.unwrapAmount(reqId));
        ghostPendingUnwrapPlaintext += burntPt;
        pendingUnwraps.push(reqId);
    }

    function finalizeUnwrap(uint256 idxSeed) external {
        if (pendingUnwraps.length == 0) return;
        uint256 idx = idxSeed % pendingUnwraps.length;
        bytes32 reqId = pendingUnwraps[idx];
        pendingUnwraps[idx] = pendingUnwraps[pendingUnwraps.length - 1];
        pendingUnwraps.pop();

        bytes32 burntHandle = wrapper.unwrapAmount(reqId);
        uint256 burntPt = _pt(burntHandle);
        (bytes[] memory outputs, bytes[] memory sigs) = _validDecryption(burntHandle);

        wrapper.finalizeUnwrap(uint256(reqId), outputs, sigs);
        ghostPendingUnwrapPlaintext -= burntPt;

        (,, uint256 parkedAmt) = wrapper.parkedUnwrap(reqId);
        if (parkedAmt > 0) {
            parkedUnwraps.push(reqId);
        }
    }

    function toggleBlock(uint256 actorSeed, bool blocked) external {
        underlying.setBlocked(_actor(actorSeed), blocked);
    }

    function claimUnwrapped(uint256 idxSeed) external {
        if (parkedUnwraps.length == 0) return;
        uint256 idx = idxSeed % parkedUnwraps.length;
        bytes32 reqId = parkedUnwraps[idx];
        (, address receiver,) = wrapper.parkedUnwrap(reqId);
        if (underlying.blocked(receiver)) return;

        parkedUnwraps[idx] = parkedUnwraps[parkedUnwraps.length - 1];
        parkedUnwraps.pop();
        wrapper.claimUnwrapped(reqId);
    }
}

/// @notice Stateful invariant tests for ERC7984ERC20Wrapper backing conservation and parked unwrap accounting.
contract ERC7984WrapperInvariantTest is BubbleTestBase {
    BlockableERC20 private underlying;
    ERC7984ERC20WrapperDisclosureMock private wrapper;
    ERC7984WrapperHandler private wrapperHandler;
    address[] private _targets;

    function setUp() external {
        _installBubbleMocks();
        underlying = new BlockableERC20("Test USD", "TUSD");
        wrapper = new ERC7984ERC20WrapperDisclosureMock(underlying, "cTUSD", "cTUSD");
        wrapperHandler = new ERC7984WrapperHandler(underlying, wrapper, acl, handler);
        _targets.push(address(wrapperHandler));
    }

    function targetContracts() public view returns (address[] memory) {
        return _targets;
    }

    function invariant_wrapperBackingConservation() external view {
        uint256 held = underlying.balanceOf(address(wrapper));
        uint256 supply = _pt(wrapper.confidentialTotalSupply());
        uint256 parked = wrapper.totalParkedUnwrap();
        uint256 pending = wrapperHandler.ghostPendingUnwrapPlaintext();

        require(held == supply + parked + pending, "exact backing accounting broken");
        require(held >= supply + parked, "under-backed wrapper");
        require(wrapper.inferredTotalSupply() >= supply, "inferredTotalSupply below actual supply");
    }

    function invariant_wrapperSupplyEqualsSumOfBalances() external view {
        uint256 sum = 0;
        uint256 n = wrapperHandler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            sum += _pt(wrapper.confidentialBalanceOf(wrapperHandler.actors(i)));
        }
        require(sum == _pt(wrapper.confidentialTotalSupply()), "wrapper supply != sum(balances)");
    }
}
