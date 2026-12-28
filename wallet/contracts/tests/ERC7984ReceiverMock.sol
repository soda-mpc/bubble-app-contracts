// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {IERC7984} from "../interfaces/IERC7984.sol";
import {IERC7984Receiver} from "../interfaces/IERC7984Receiver.sol";

/// @notice Test-only ERC-7984 receiver with a configurable answer.
contract ERC7984ReceiverMock is IERC7984Receiver {
    enum Mode {
        Accept,
        Reject,
        /// Answers with the zero handle (counts as false).
        RejectZero,
        RevertWithReason,
        RevertEmpty,
        /// Answers with a handle the receiver holds no rights on.
        ForeignHandle,
        /// Re-enters the token to send its whole balance to `sink`, then answers false.
        SpendAllAndReject,
        /// Calls `sink` with `callData` (reverting if it fails), then answers false.
        CallThenReject,
        /// Succeeds with a 4-byte answer.
        ShortAnswer,
        /// Succeeds with a 64-byte answer.
        LongAnswer
    }

    error ReceiverRejected();

    event Received(address operator, address from, bytes32 amount, bytes data);

    Mode public mode;
    address public sink;
    bytes public callData;

    function setMode(Mode mode_) external {
        mode = mode_;
    }

    function setSink(address sink_) external {
        sink = sink_;
    }

    function setCallData(bytes calldata callData_) external {
        callData = callData_;
    }

    function onConfidentialTransferReceived(address operator, address from, bytes32 amount, bytes calldata data)
        external
        returns (bytes32)
    {
        Mode m = mode;
        if (m == Mode.RevertWithReason) revert ReceiverRejected();
        if (m == Mode.RevertEmpty) revert();
        if (m == Mode.RejectZero) return bytes32(0);
        if (m == Mode.ForeignHandle) return bytes32(uint256(0xdead));
        if (m == Mode.ShortAnswer || m == Mode.LongAnswer) {
            uint256 size = m == Mode.ShortAnswer ? 4 : 64;
            assembly {
                mstore(0x00, 0)
                mstore(0x20, 0)
                return(0x00, size)
            }
        }

        emit Received(operator, from, amount, data);
        if (m == Mode.SpendAllAndReject) {
            IERC7984 token = IERC7984(msg.sender);
            token.confidentialTransfer(sink, token.confidentialBalanceOf(address(this)));
        }
        if (m == Mode.CallThenReject) {
            (bool ok, bytes memory ret) = sink.call(callData);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        gtBool answer = MpcCore.setPublic(m == Mode.Accept);
        MpcCore.permitTransient(answer, msg.sender);
        return bytes32(gtBool.unwrap(answer));
    }
}
