// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984} from "../contracts/token/ERC7984/ERC7984.sol";
import {ERC7984Disclosure} from "../contracts/token/ERC7984/extensions/ERC7984Disclosure.sol";
import {ERC7984ERC20Wrapper} from "../contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {MpcDecryptionRequests} from "../contracts/utils/MpcDecryptionRequests.sol";
import {ERC7984Mock} from "../contracts/tests/ERC7984Mock.sol";
import {ERC7984ERC20WrapperDisclosureMock} from "../contracts/tests/ERC7984ERC20WrapperDisclosureMock.sol";
import {ERC7984ReceiverMock} from "../contracts/tests/ERC7984ReceiverMock.sol";
import {ERC7984ObserversMock} from "../contracts/tests/ERC7984ObserversMock.sol";
import {ERC7984TotalSupplyObserverMock} from "../contracts/tests/ERC7984TotalSupplyObserverMock.sol";
import {BlockableERC20} from "../contracts/tests/BlockableERC20.sol";
import {BubbleTestBase, MockGCACL} from "./mocks/BubbleHostMocks.sol";

/// @notice Helper contract to verify transient operator permits within the same transaction.
contract OperatorCaller {
    function forwardTransferFrom(
        ERC7984Mock token,
        MockGCACL acl,
        address from,
        address to,
        bytes32 amount,
        bytes calldata data
    ) external returns (bytes32 moved, bool permittedInTx) {
        moved = token.confidentialTransferFrom(from, to, amount, data);
        permittedInTx = acl.isPermittedTransient(uint256(moved), address(this));
    }
}

/// @notice Property and fuzz tests for ERC-7984 core, operators, transfer-and-call, disclosure, ACL, observers,
///         and ERC-20 wrapper semantics against local Bubble host mocks.
contract ERC7984PropertiesTest is BubbleTestBase {
    ERC7984Mock private token;
    ERC7984ReceiverMock private receiver;

    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant CAROL = address(0xCA201);
    address private constant OPERATOR = address(0x09E2);

    function setUp() external {
        _installBubbleMocks();
        token = new ERC7984Mock("Confidential Token", "cTOK", "https://example.invalid/meta");
        receiver = new ERC7984ReceiverMock();
    }

    // ---------------------------------------------------------------------------------------------
    // Supply conservation & zero-failure-leakage arithmetic
    // ---------------------------------------------------------------------------------------------

    function testFuzz_mintAndTransferConservesSupply(uint128 mintAmt, uint128 sendAmt) external {
        token.mint(ALICE, mintAmt);
        (bytes32 amtHandle, bytes memory data) = _onchainInput(ALICE, sendAmt);

        vm.prank(ALICE);
        bytes32 moved = token.confidentialTransfer(BOB, amtHandle, data);

        uint256 expectedMoved = sendAmt <= mintAmt ? sendAmt : 0;
        require(_pt(moved) == expectedMoved, "moved mismatch");
        require(_pt(token.confidentialBalanceOf(ALICE)) == mintAmt - expectedMoved, "alice balance");
        require(_pt(token.confidentialBalanceOf(BOB)) == expectedMoved, "bob balance");
        require(
            _pt(token.confidentialBalanceOf(ALICE)) + _pt(token.confidentialBalanceOf(BOB))
                == _pt(token.confidentialTotalSupply()),
            "supply not conserved"
        );
    }

    function testFuzz_insufficientBalanceTransferMovesZeroNoRevert(uint128 bal, uint128 extra) external {
        vm.assume(extra > 0);
        uint256 over = uint256(bal) + uint256(extra);
        token.mint(ALICE, bal);
        (bytes32 amtHandle, bytes memory data) = _onchainInput(ALICE, over);

        vm.prank(ALICE);
        bytes32 moved = token.confidentialTransfer(BOB, amtHandle, data);

        require(_pt(moved) == 0, "must move zero");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal, "alice balance changed");
        require(_pt(token.confidentialBalanceOf(BOB)) == 0, "bob balance changed");
        require(_pt(token.confidentialTotalSupply()) == bal, "supply changed");
    }

    function testFuzz_insufficientBalanceBurnMovesZeroNoRevert(uint128 bal, uint128 extra) external {
        vm.assume(extra > 0);
        token.mint(ALICE, bal);
        bytes32 burnt = token.burn(ALICE, uint256(bal) + uint256(extra));

        require(_pt(burnt) == 0, "must burn zero");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal, "alice balance changed");
        require(_pt(token.confidentialTotalSupply()) == bal, "supply changed");
    }

    function testFuzz_selfTransferPreservesBalanceAndMovesZeroOnInsufficient(uint128 bal, uint128 amt) external {
        token.mint(ALICE, bal);
        (bytes32 amtHandle, bytes memory data) = _onchainInput(ALICE, amt);

        vm.prank(ALICE);
        bytes32 moved = token.confidentialTransfer(ALICE, amtHandle, data);

        uint256 expected = amt <= bal ? amt : 0;
        require(_pt(moved) == expected, "self-transfer moved mismatch");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal, "self-transfer altered balance");
        require(_pt(token.confidentialTotalSupply()) == bal, "self-transfer altered supply");
    }

    function testFuzz_mintOverflowMovesZeroAndPreservesSupply(uint128 extra) external {
        vm.assume(extra > 0);
        uint256 nearMax = type(uint256).max - 10;
        token.mint(ALICE, nearMax);

        uint256 overflowAmt = 11 + (uint256(extra) % 1000);
        bytes32 minted = token.mint(BOB, overflowAmt);

        require(_pt(minted) == 0, "overflow mint must move zero");
        require(_pt(token.confidentialTotalSupply()) == nearMax, "supply altered on overflow");
        require(_pt(token.confidentialBalanceOf(ALICE)) == nearMax, "alice balance altered");
        require(_pt(token.confidentialBalanceOf(BOB)) == 0, "bob received overflow mint");
    }

    // ---------------------------------------------------------------------------------------------
    // Operator semantics
    // ---------------------------------------------------------------------------------------------

    function testFuzz_operatorWindowBoundaries(uint48 until, uint48 nowTs) external {
        vm.warp(nowTs);
        require(token.isOperator(ALICE, ALICE), "holder must be own operator");
        require(!token.isOperator(ALICE, OPERATOR) || nowTs == 0, "unexpected initial operator");

        vm.prank(ALICE);
        token.setOperator(OPERATOR, until);

        require(token.isOperator(ALICE, OPERATOR) == (nowTs <= until), "operator window boundary");
    }

    function test_operatorInvalidZeroAndSelfRevert() external {
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidOperator.selector, address(0)));
        token.setOperator(address(0), type(uint48).max);

        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidOperator.selector, ALICE));
        token.setOperator(ALICE, type(uint48).max);
    }

    function test_operatorRevokeAndUnauthorizedTransferFromRevert() external {
        token.mint(ALICE, 100);
        vm.warp(1000);

        OperatorCaller opCaller = new OperatorCaller();
        vm.prank(ALICE);
        token.setOperator(address(opCaller), 1050);
        vm.prank(ALICE);
        token.setOperator(OPERATOR, 1050);

        (bytes32 h1, bytes memory d1) = _onchainInput(address(opCaller), 40);
        (bytes32 moved, bool permittedInTx) = opCaller.forwardTransferFrom(token, acl, ALICE, BOB, h1, d1);
        require(_pt(moved) == 40, "operator transfer failed");
        require(permittedInTx, "operator must get transient permit during tx");
        require(!acl.isPermitted(uint256(moved), address(opCaller)), "transient permit must expire after tx");

        // Advance past expiry
        vm.warp(1051);
        (bytes32 h2, bytes memory d2) = _onchainInput(OPERATOR, 10);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984UnauthorizedSpender.selector, ALICE, OPERATOR));
        token.confidentialTransferFrom(ALICE, BOB, h2, d2);

        // Re-grant then revoke with until = 0
        vm.prank(ALICE);
        token.setOperator(OPERATOR, 2000);
        vm.prank(ALICE);
        token.setOperator(OPERATOR, 0);

        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984UnauthorizedSpender.selector, ALICE, OPERATOR));
        token.confidentialTransferFrom(ALICE, BOB, h2, d2);
    }

    // ---------------------------------------------------------------------------------------------
    // Transfer-and-call semantics
    // ---------------------------------------------------------------------------------------------

    function testFuzz_transferAndCallAccept(uint128 bal, uint128 amt) external {
        token.mint(ALICE, bal);
        receiver.setMode(ERC7984ReceiverMock.Mode.Accept);

        (bytes32 h, bytes memory d) = _onchainInput(ALICE, amt);
        vm.prank(ALICE);
        bytes32 net = token.confidentialTransferAndCall(address(receiver), h, d, hex"cafe");

        uint256 expected = amt <= bal ? amt : 0;
        require(_pt(net) == expected, "net transferred");
        require(_pt(token.confidentialBalanceOf(address(receiver))) == expected, "receiver bal");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal - expected, "alice bal");
    }

    function testFuzz_transferAndCallRejectRefundsAtomically(uint128 bal, uint128 amt) external {
        token.mint(ALICE, bal);
        receiver.setMode(ERC7984ReceiverMock.Mode.Reject);

        (bytes32 h, bytes memory d) = _onchainInput(ALICE, amt);
        vm.prank(ALICE);
        bytes32 net = token.confidentialTransferAndCall(address(receiver), h, d, "");

        require(_pt(net) == 0, "net must be zero on reject");
        require(_pt(token.confidentialBalanceOf(address(receiver))) == 0, "receiver bal must be zero");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal, "alice bal must be refunded");
        require(_pt(token.confidentialTotalSupply()) == bal, "supply conserved");
    }

    function testFuzz_transferAndCallRejectZeroRefundsAtomically(uint128 bal, uint128 amt) external {
        token.mint(ALICE, bal);
        receiver.setMode(ERC7984ReceiverMock.Mode.RejectZero);

        (bytes32 h, bytes memory d) = _onchainInput(ALICE, amt);
        vm.prank(ALICE);
        bytes32 net = token.confidentialTransferAndCall(address(receiver), h, d, "");

        require(_pt(net) == 0, "net must be zero on rejectZero");
        require(_pt(token.confidentialBalanceOf(address(receiver))) == 0, "receiver bal");
        require(_pt(token.confidentialBalanceOf(ALICE)) == bal, "alice bal");
    }

    function testFuzz_transferAndCallSpendAllAndRejectNetAccounting(uint128 amt) external {
        vm.assume(amt > 0);
        token.mint(ALICE, amt);
        receiver.setMode(ERC7984ReceiverMock.Mode.SpendAllAndReject);
        receiver.setSink(CAROL);

        (bytes32 h, bytes memory d) = _onchainInput(ALICE, amt);
        vm.prank(ALICE);
        bytes32 net = token.confidentialTransferAndCall(address(receiver), h, d, "");

        // Receiver spent the full amount to CAROL, so refund moved 0 and net == amt.
        require(_pt(net) == amt, "net must reflect unrefunded amount");
        require(_pt(token.confidentialBalanceOf(ALICE)) == 0, "alice bal");
        require(_pt(token.confidentialBalanceOf(address(receiver))) == 0, "receiver bal");
        require(_pt(token.confidentialBalanceOf(CAROL)) == amt, "carol bal");
        require(_pt(token.confidentialTotalSupply()) == amt, "supply conserved");
    }

    function test_transferAndCallInvalidReceiversAndForeignHandleRevert() external {
        token.mint(ALICE, 100);
        (bytes32 h, bytes memory d) = _onchainInput(ALICE, 10);

        // Zero receiver
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidReceiver.selector, address(0)));
        token.confidentialTransferAndCall(address(0), h, d, "");

        // Token itself as receiver
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidReceiver.selector, address(token)));
        token.confidentialTransferAndCall(address(token), h, d, "");

        // Foreign handle returned by receiver
        receiver.setMode(ERC7984ReceiverMock.Mode.ForeignHandle);
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC7984.ERC7984UnauthorizedUseOfEncryptedAmount.selector, bytes32(uint256(0xdead)), address(receiver)
            )
        );
        token.confidentialTransferAndCall(address(receiver), h, d, "");

        // Revert with custom reason bubbles up
        receiver.setMode(ERC7984ReceiverMock.Mode.RevertWithReason);
        vm.prank(ALICE);
        vm.expectRevert(ERC7984ReceiverMock.ReceiverRejected.selector);
        token.confidentialTransferAndCall(address(receiver), h, d, "");

        // Empty revert and bad return lengths map to ERC7984InvalidReceiver
        receiver.setMode(ERC7984ReceiverMock.Mode.RevertEmpty);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidReceiver.selector, address(receiver)));
        token.confidentialTransferAndCall(address(receiver), h, d, "");

        receiver.setMode(ERC7984ReceiverMock.Mode.ShortAnswer);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidReceiver.selector, address(receiver)));
        token.confidentialTransferAndCall(address(receiver), h, d, "");

        receiver.setMode(ERC7984ReceiverMock.Mode.LongAnswer);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ERC7984.ERC7984InvalidReceiver.selector, address(receiver)));
        token.confidentialTransferAndCall(address(receiver), h, d, "");
    }

    // ---------------------------------------------------------------------------------------------
    // ACL, off-chain inputs, disclosure, cross-callback isolation, observers, wrapper parking
    // ---------------------------------------------------------------------------------------------

    function test_aclUnauthorizedHandleReverts() external {
        bytes32 aliceHandle = token.mint(ALICE, 100);
        // BOB has no GCACL rights on aliceHandle
        vm.prank(BOB);
        vm.expectRevert(
            abi.encodeWithSelector(ERC7984.ERC7984UnauthorizedUseOfEncryptedAmount.selector, aliceHandle, BOB)
        );
        token.confidentialTransfer(CAROL, aliceHandle);
    }

    function test_offchainValidatedInputWrongTypeAndValid() external {
        token.mint(ALICE, 100);
        // Wrong type (SBOOL_T instead of SUINT256_T)
        uint256 boolHandle = handler.mintOffchainHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), 1);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = hex"01";

        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(ERC7984.ERC7984InvalidEncryptedInput.selector, bytes32(boolHandle))
        );
        token.confidentialTransfer(BOB, bytes32(boolHandle), abi.encode(sigs));

        // Valid SUINT256_T off-chain handle
        uint256 validHandle = handler.mintOffchainHandle(uint8(MpcCore.MPC_TYPE.SUINT256_T), 25);
        vm.prank(ALICE);
        bytes32 moved = token.confidentialTransfer(BOB, bytes32(validHandle), abi.encode(sigs));
        require(_pt(moved) == 25, "offchain input transfer failed");
    }

    function testFuzz_disclosureHappyPathAndNoReplay(uint128 amt) external {
        vm.assume(amt > 0);
        BlockableERC20 underlying = new BlockableERC20("Test USD", "TUSD");
        ERC7984ERC20WrapperDisclosureMock w = new ERC7984ERC20WrapperDisclosureMock(underlying, "cTUSD", "cTUSD");

        underlying.mint(ALICE, amt);
        vm.startPrank(ALICE);
        underlying.approve(address(w), amt);
        w.wrap(ALICE, amt);
        bytes32 balHandle = w.confidentialBalanceOf(ALICE);
        uint256 reqId = w.requestDiscloseEncryptedAmount(balHandle);
        vm.stopPrank();

        require(w.pendingDisclosure(reqId) == balHandle, "pendingDisclosure mismatch");

        (bytes[] memory outputs, bytes[] memory sigs) = _validDecryption(balHandle);
        w.finalizeDisclosure(reqId, outputs, sigs);
        require(w.pendingDisclosure(reqId) == bytes32(0), "disclosure must clear after finalize");

        // Replay must revert
        vm.expectRevert(abi.encodeWithSelector(MpcDecryptionRequests.MpcDecryptionUnknownRequest.selector, reqId));
        w.finalizeDisclosure(reqId, outputs, sigs);
    }

    function test_disclosureUnauthorizedAndUnknownHandleRevert() external {
        BlockableERC20 underlying = new BlockableERC20("Test USD", "TUSD");
        ERC7984ERC20WrapperDisclosureMock w = new ERC7984ERC20WrapperDisclosureMock(underlying, "cTUSD", "cTUSD");

        underlying.mint(ALICE, 100);
        vm.startPrank(ALICE);
        underlying.approve(address(w), 100);
        w.wrap(ALICE, 100);
        vm.stopPrank();

        bytes32 aliceBal = w.confidentialBalanceOf(ALICE);

        // BOB is not permitted on ALICE's balance handle
        vm.prank(BOB);
        vm.expectRevert(
            abi.encodeWithSelector(ERC7984.ERC7984UnauthorizedUseOfEncryptedAmount.selector, aliceBal, BOB)
        );
        w.requestDiscloseEncryptedAmount(aliceBal);

        // Handle permitted to ALICE but NOT to wrapper w
        uint256 foreignHandle = handler.mintOffchainHandle(uint8(MpcCore.MPC_TYPE.SUINT256_T), 42);
        acl.permit(foreignHandle, ALICE);
        vm.prank(ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC7984Disclosure.ERC7984DisclosureUnknownHandle.selector, bytes32(foreignHandle)
            )
        );
        w.requestDiscloseEncryptedAmount(bytes32(foreignHandle));
    }

    function test_crossCallbackSettlementReverts() external {
        BlockableERC20 underlying = new BlockableERC20("Test USD", "TUSD");
        ERC7984ERC20WrapperDisclosureMock w = new ERC7984ERC20WrapperDisclosureMock(underlying, "cTUSD", "cTUSD");

        underlying.mint(ALICE, 200);
        vm.startPrank(ALICE);
        underlying.approve(address(w), 200);
        w.wrap(ALICE, 200);

        bytes32 balHandle = w.confidentialBalanceOf(ALICE);
        uint256 discReqId = w.requestDiscloseEncryptedAmount(balHandle);

        (bytes32 amtH, bytes memory data) = _onchainInput(ALICE, 50);
        bytes32 unwrapReqId = w.unwrap(ALICE, ALICE, amtH, data);
        vm.stopPrank();

        // Trying to settle disclosure via finalizeUnwrap must revert with MpcDecryptionWrongCallback
        (bytes[] memory discOut, bytes[] memory discSigs) = _validDecryption(balHandle);
        vm.expectRevert(
            abi.encodeWithSelector(
                MpcDecryptionRequests.MpcDecryptionWrongCallback.selector,
                discReqId,
                w.finalizeDisclosure.selector,
                w.finalizeUnwrap.selector
            )
        );
        w.finalizeUnwrap(discReqId, discOut, discSigs);

        // Trying to settle unwrap via finalizeDisclosure must revert with MpcDecryptionWrongCallback
        bytes32 burntHandle = w.unwrapAmount(unwrapReqId);
        (bytes[] memory unwrapOut, bytes[] memory unwrapSigs) = _validDecryption(burntHandle);
        vm.expectRevert(
            abi.encodeWithSelector(
                MpcDecryptionRequests.MpcDecryptionWrongCallback.selector,
                uint256(unwrapReqId),
                w.finalizeUnwrap.selector,
                w.finalizeDisclosure.selector
            )
        );
        w.finalizeDisclosure(uint256(unwrapReqId), unwrapOut, unwrapSigs);
    }

    function test_observersAndTotalSupplyObserverAcl() external {
        ERC7984ObserversMock obsToken = new ERC7984ObserversMock("Obs", "cOBS", "");
        obsToken.addObserver(CAROL);
        bytes32 minted = obsToken.mint(ALICE, 500);
        require(acl.isPermittedToView(address(obsToken), CAROL, uint256(minted)), "observer must view handle");

        obsToken.removeObserver(CAROL);
        require(!acl.isPermittedToView(address(obsToken), CAROL, uint256(minted)), "removed observer lost view");

        ERC7984TotalSupplyObserverMock tsToken = new ERC7984TotalSupplyObserverMock("TS", "cTS", "");
        tsToken.setTotalSupplyObserver(CAROL);
        bytes32 sup1 = tsToken.confidentialTotalSupply();
        require(acl.isPermitted(uint256(sup1), CAROL), "initial supply permitted to observer");

        tsToken.mint(ALICE, 123);
        bytes32 sup2 = tsToken.confidentialTotalSupply();
        require(acl.isPermitted(uint256(sup2), CAROL), "updated supply permitted to observer");

        tsToken.setTotalSupplyObserver(BOB);
        tsToken.mint(ALICE, 456);
        bytes32 sup3 = tsToken.confidentialTotalSupply();
        require(acl.isPermitted(uint256(sup3), BOB), "new observer permitted");
        require(!acl.isPermitted(uint256(sup3), CAROL), "old observer must not get new supply handle");
    }

    function testFuzz_wrapperWrapUnwrapParkingAndClaim(uint128 wrapAmt, uint128 unwrapAmt) external {
        vm.assume(wrapAmt > 0);
        BlockableERC20 underlying = new BlockableERC20("Test USD", "TUSD");
        ERC7984ERC20WrapperDisclosureMock w = new ERC7984ERC20WrapperDisclosureMock(underlying, "cTUSD", "cTUSD");

        underlying.mint(ALICE, wrapAmt);
        vm.startPrank(ALICE);
        underlying.approve(address(w), wrapAmt);
        w.wrap(ALICE, wrapAmt);

        (bytes32 amtH, bytes memory data) = _onchainInput(ALICE, unwrapAmt);
        bytes32 reqId = w.unwrap(ALICE, BOB, amtH, data);
        vm.stopPrank();

        uint256 expectedBurnt = unwrapAmt <= wrapAmt ? unwrapAmt : 0;
        bytes32 burntHandle = w.unwrapAmount(reqId);
        require(_pt(burntHandle) == expectedBurnt, "burnt amount mismatch");

        // Block BOB on underlying so finalizeUnwrap parks the payout instead of reverting
        underlying.setBlocked(BOB, true);
        (bytes[] memory outputs, bytes[] memory sigs) = _validDecryption(burntHandle);
        w.finalizeUnwrap(uint256(reqId), outputs, sigs);

        require(w.totalParkedUnwrap() == expectedBurnt, "parked total mismatch");
        require(
            underlying.balanceOf(address(w)) == _pt(w.confidentialTotalSupply()) + w.totalParkedUnwrap(),
            "backing mismatch while parked"
        );

        if (expectedBurnt > 0) {
            // Unblock BOB and claim
            underlying.setBlocked(BOB, false);
            w.claimUnwrapped(reqId);
            require(w.totalParkedUnwrap() == 0, "parked not cleared");
            require(underlying.balanceOf(BOB) == expectedBurnt, "bob did not receive underlying");
            require(underlying.balanceOf(address(w)) == _pt(w.confidentialTotalSupply()), "final backing mismatch");
        }
    }
}
