// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@sodalabs/bubble-core-contracts/contracts/bubble/MpcCore.sol";
import {BubbleAddresses} from "@sodalabs/bubble-core-contracts/contracts/bubble/BubbleAddresses.sol";

/// @notice Minimal Foundry cheatcode interface so the suite needs no forge-std dependency.
interface Vm {
    function chainId(uint256 newChainId) external;
    function etch(address target, bytes calldata newRuntimeBytecode) external;
    function prank(address msgSender) external;
    function startPrank(address msgSender) external;
    function stopPrank() external;
    function warp(uint256 newTimestamp) external;
    function roll(uint256 newHeight) external;
    function expectRevert(bytes calldata revertData) external;
    function expectRevert(bytes4 revertData) external;
    function expectRevert() external;
    function assume(bool condition) external pure;
}

/// @notice Local in-memory GCACL mock for deterministic Foundry property and invariant tests.
/// @dev Enforces persistent and transient (EIP-1153) permissions, plus full-view observer grants.
contract MockGCACL {
    mapping(uint256 handle => mapping(address account => bool)) private _persistent;
    mapping(address permitter => mapping(address permittee => uint64)) private _fullViewExp;

    function _transientSlot(uint256 handle, address account) private pure returns (bytes32) {
        return keccak256(abi.encode("bubble.mock.acl.transient", handle, account));
    }

    function permit(uint256 handle, address account) external {
        require(handle != 0, "MockGCACL: zero handle");
        _persistent[handle][account] = true;
    }

    function permit(uint256 handle, address account, uint32) external {
        require(handle != 0, "MockGCACL: zero handle");
        _persistent[handle][account] = true;
    }

    function permitTransient(uint256 handle, address account) external {
        require(handle != 0, "MockGCACL: zero handle");
        bytes32 slot = _transientSlot(handle, account);
        assembly {
            tstore(slot, 1)
        }
    }

    function isPermittedPersistent(uint256 handle, address account) public view returns (bool) {
        return _persistent[handle][account];
    }

    function isPermittedTransient(uint256 handle, address account) public view returns (bool) {
        bytes32 slot = _transientSlot(handle, account);
        uint256 val;
        assembly {
            val := tload(slot)
        }
        return val != 0;
    }

    function isPermitted(uint256 handle, address account) external view returns (bool) {
        return isPermittedPersistent(handle, account) || isPermittedTransient(handle, account);
    }

    function permitFullViewAccess(address permittee, uint64 expirationDate) external {
        _fullViewExp[msg.sender][permittee] = expirationDate;
    }

    function revokeFullViewPermission(address permittee) external {
        delete _fullViewExp[msg.sender][permittee];
    }

    function isFullViewPermitted(address permitter, address permittee) public view returns (bool) {
        uint64 exp = _fullViewExp[permitter][permittee];
        return exp != 0 && block.timestamp <= exp;
    }

    function isPermittedToView(address permitter, address permittee, uint256 handle) external view returns (bool) {
        return isFullViewPermitted(permitter, permittee) && isPermittedPersistent(handle, permitter);
    }
}

/// @notice Local in-memory GCHandler mock tracking plaintext values behind Bubble handles.
/// @dev Encodes MPC_TYPE in bits 24..31 to match MpcCore.HANDLE_TYPE_SHIFT and enforces GCACL checks on inputs.
contract MockGCHandler {
    uint256 private _nextId = 1;
    mapping(uint256 handle => uint256) public plaintext;
    mapping(uint256 handle => bool) public exists;

    struct DecryptionRequest {
        address caller;
        uint256[] handles;
        bytes4 callbackSelector;
    }

    mapping(address caller => mapping(uint256 decryptID => DecryptionRequest)) private _requests;

    function _acl() private view returns (MockGCACL) {
        return MockGCACL(BubbleAddresses.gcAcl());
    }

    function _requirePermitted(uint256 handle) private view {
        require(exists[handle], "MockGCHandler: unknown handle");
        require(_acl().isPermitted(handle, msg.sender), "MockGCHandler: caller not permitted");
    }

    function _mintHandle(uint8 mpcType, uint256 value) private returns (uint256 handle) {
        uint256 id = _nextId++;
        handle = (id << 32) | (uint256(mpcType) << 24);
        plaintext[handle] = value;
        exists[handle] = true;
        _acl().permitTransient(handle, msg.sender);
    }

    /// @notice Test helper to create an off-chain validated handle with a given plaintext and type.
    function mintOffchainHandle(uint8 mpcType, uint256 value) external returns (uint256 handle) {
        uint256 id = _nextId++;
        handle = (id << 32) | (uint256(mpcType) << 24);
        plaintext[handle] = value;
        exists[handle] = true;
    }

    function SetPublic(bytes1 metaData, uint256 ct) external returns (uint256 result) {
        return _mintHandle(uint8(metaData), ct);
    }

    function ValidateCiphertext(bytes1 metaData, address, uint256 ciphertextHigh, uint256 ciphertextLow)
        external
        returns (uint256 result)
    {
        uint256 value = (ciphertextHigh << 128) | (ciphertextLow & type(uint128).max);
        return _mintHandle(uint8(metaData), value);
    }

    function ValidateCiphertext(bytes1 metaData, address, uint256 ciphertext) external returns (uint256 result) {
        return _mintHandle(uint8(metaData), ciphertext);
    }

    function Add(bytes3 metaData, uint256 lhs, uint256 rhs) external returns (uint256 result) {
        _requirePermitted(lhs);
        _requirePermitted(rhs);
        uint256 res;
        unchecked {
            res = plaintext[lhs] + plaintext[rhs];
        }
        return _mintHandle(uint8(metaData[0]), res);
    }

    function Sub(bytes3 metaData, uint256 lhs, uint256 rhs) external returns (uint256 result) {
        _requirePermitted(lhs);
        _requirePermitted(rhs);
        uint256 res;
        unchecked {
            res = plaintext[lhs] - plaintext[rhs];
        }
        return _mintHandle(uint8(metaData[0]), res);
    }

    function CheckedAdd(bytes3 metaData, uint256 lhs, uint256 rhs)
        external
        returns (uint256 overflowBit, uint256 result)
    {
        _requirePermitted(lhs);
        _requirePermitted(rhs);
        uint256 a = plaintext[lhs];
        uint256 b = plaintext[rhs];
        uint256 sum;
        unchecked {
            sum = a + b;
        }
        bool overflow = sum < a;
        overflowBit = _mintHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), overflow ? 1 : 0);
        result = _mintHandle(uint8(metaData[0]), sum);
    }

    function CheckedSub(bytes3 metaData, uint256 lhs, uint256 rhs)
        external
        returns (uint256 underflowBit, uint256 result)
    {
        _requirePermitted(lhs);
        _requirePermitted(rhs);
        uint256 a = plaintext[lhs];
        uint256 b = plaintext[rhs];
        bool underflow = a < b;
        uint256 diff;
        unchecked {
            diff = a - b;
        }
        underflowBit = _mintHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), underflow ? 1 : 0);
        result = _mintHandle(uint8(metaData[0]), diff);
    }

    function Ge(bytes3, uint256 lhs, uint256 rhs) external returns (uint256 result) {
        _requirePermitted(lhs);
        _requirePermitted(rhs);
        return _mintHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), plaintext[lhs] >= plaintext[rhs] ? 1 : 0);
    }

    function Mux(bytes3 metaData, uint256 bit, uint256 a, uint256 b) external returns (uint256 result) {
        _requirePermitted(bit);
        _requirePermitted(a);
        _requirePermitted(b);
        uint256 val = plaintext[bit] != 0 ? plaintext[b] : plaintext[a];
        return _mintHandle(uint8(metaData[0]), val);
    }

    function Transfer(bytes4 metaData, uint256 from, uint256 to, uint256 amount)
        external
        returns (uint256 new_from, uint256 new_to, uint256 res)
    {
        _requirePermitted(from);
        _requirePermitted(to);
        _requirePermitted(amount);
        uint256 f = plaintext[from];
        uint256 t = plaintext[to];
        uint256 amt = plaintext[amount];
        bool ok = f >= amt && t <= type(uint256).max - amt;
        if (ok) {
            new_from = _mintHandle(uint8(metaData[0]), f - amt);
            new_to = _mintHandle(uint8(metaData[1]), t + amt);
            res = _mintHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), 1);
        } else {
            new_from = _mintHandle(uint8(metaData[0]), f);
            new_to = _mintHandle(uint8(metaData[1]), t);
            res = _mintHandle(uint8(MpcCore.MPC_TYPE.SBOOL_T), 0);
        }
    }

    function RequestDecryption(uint256 decryptID, uint256[] calldata handles, bytes4 callbackSelector) external {
        require(callbackSelector != bytes4(0), "MockGCHandler: missing callback");
        for (uint256 i = 0; i < handles.length; i++) {
            _requirePermitted(handles[i]);
        }
        _requests[msg.sender][decryptID] = DecryptionRequest({
            caller: msg.sender,
            handles: handles,
            callbackSelector: callbackSelector
        });
    }
}

/// @notice Local in-memory GCVerifier mock that verifies outputs match MockGCHandler plaintexts.
contract MockGCVerifier {
    function verifyDecryptionSignatures(
        uint256[] memory handlesList,
        bytes[] memory decryptedResult,
        bytes[] memory signatures
    ) external view returns (bool) {
        if (signatures.length == 0 || handlesList.length != decryptedResult.length) return false;
        MockGCHandler handler = MockGCHandler(BubbleAddresses.gcHandler());
        for (uint256 i = 0; i < handlesList.length; i++) {
            if (!handler.exists(handlesList[i])) return false;
            if (decryptedResult[i].length != 32) return false;
            uint256 claimed = abi.decode(decryptedResult[i], (uint256));
            if (claimed != handler.plaintext(handlesList[i])) return false;
        }
        return true;
    }

    function verifyInput(uint256 handle, address, bytes[] calldata signatures) external {
        require(signatures.length > 0, "MockGCVerifier: missing signatures");
        MockGCHandler handler = MockGCHandler(BubbleAddresses.gcHandler());
        require(handler.exists(handle), "MockGCVerifier: unknown handle");
        MockGCACL(BubbleAddresses.gcAcl()).permitTransient(handle, msg.sender);
    }
}

/// @notice Base test contract that installs the local Bubble host mocks at Sepolia's BubbleAddresses.
abstract contract BubbleTestBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockGCACL internal acl;
    MockGCHandler internal handler;
    MockGCVerifier internal verifier;

    function _installBubbleMocks() internal {
        vm.chainId(BubbleAddresses.CHAIN_SEPOLIA);

        MockGCACL aclImpl = new MockGCACL();
        MockGCHandler handlerImpl = new MockGCHandler();
        MockGCVerifier verifierImpl = new MockGCVerifier();

        address aclAddr = BubbleAddresses.gcAcl();
        address handlerAddr = BubbleAddresses.gcHandler();
        address verifierAddr = BubbleAddresses.gcDecryptionVerifier();

        vm.etch(aclAddr, address(aclImpl).code);
        vm.etch(handlerAddr, address(handlerImpl).code);
        vm.etch(verifierAddr, address(verifierImpl).code);

        acl = MockGCACL(aclAddr);
        handler = MockGCHandler(handlerAddr);
        verifier = MockGCVerifier(verifierAddr);
    }

    function _pt(bytes32 handle) internal view returns (uint256) {
        if (handle == bytes32(0)) return 0;
        return handler.plaintext(uint256(handle));
    }

    /// @notice Builds an on-chain encrypted input pair (amount = keccak256(data), data = abi.encode(itUint256)).
    function _onchainInput(address owner, uint256 value) internal pure returns (bytes32 amount, bytes memory data) {
        itUint256 memory input = itUint256({
            userAddress: owner,
            ciphertext: ctUint256({
                ciphertextHigh: ctUint128.wrap(value >> 128),
                ciphertextLow: ctUint128.wrap(value & type(uint128).max)
            })
        });
        data = abi.encode(input);
        amount = keccak256(data);
    }

    /// @notice Builds valid mock MPC decryption outputs and signatures for a single handle.
    function _validDecryption(bytes32 handle)
        internal
        view
        returns (bytes[] memory outputs, bytes[] memory signatures)
    {
        outputs = new bytes[](1);
        outputs[0] = abi.encode(_pt(handle));
        signatures = new bytes[](1);
        signatures[0] = hex"01";
    }
}
