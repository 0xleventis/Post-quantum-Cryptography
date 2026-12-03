// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";
import "@account-abstraction/contracts/core/BaseAccount.sol";
import "@account-abstraction/contracts/core/Helpers.sol";
import "@account-abstraction/contracts/samples/callback/TokenCallbackHandler.sol";
import "./WOTS.sol";

/// @title QuantumAccount
/// @notice ERC-4337 (v0.7) smart account controlled ONLY by a post-quantum,
///         hash-based signature (WOTS+ leaves under a Merkle root, XMSS-style).
///         There is no ECDSA owner, so breaking secp256k1 gives an attacker
///         nothing here.
///
/// Key lifecycle
///  - The key is (root, pubSeed, height): 2^height one-time leaves.
///  - Every UserOperation consumes one leaf. Leaves must strictly increase,
///    so a leaf can never be accepted twice on-chain. Skipping leaves is
///    allowed (a dropped op's leaf is simply burned).
///  - Any signature may carry a NEW key; it is bound into the signed digest
///    and installed during validation. The final leaf of a tree MUST carry
///    a new key, so an account can never lock itself out by exhaustion.
///  - Only nonce key 0 is accepted, so ops are strictly sequential and the
///    monotonic-leaf rule can never strand a parallel op.
contract QuantumAccount is BaseAccount, TokenCallbackHandler, UUPSUpgradeable, Initializable {
    IEntryPoint private immutable _entryPoint;

    struct PQKey {
        bytes32 root;
        bytes32 pubSeed;
        uint32 nextLeaf;
        uint8 height;
    }

    PQKey public pqKey;

    /// @dev Signature payload, abi-encoded in userOp.signature.
    struct PQSig {
        uint32 leafIndex;
        bytes32[67] wots;
        bytes32[] authPath;
        bytes32 newRoot; // 0 = no rotation
        bytes32 newPubSeed;
        uint8 newHeight;
    }

    uint8 public constant MIN_HEIGHT = 2;
    uint8 public constant MAX_HEIGHT = 20;

    event QuantumAccountInitialized(IEntryPoint indexed entryPoint, bytes32 root, bytes32 pubSeed, uint8 height);
    event KeyRotated(bytes32 root, bytes32 pubSeed, uint8 height);
    event LeafConsumed(uint32 indexed leafIndex);

    error NotAuthorized();
    error BadHeight();
    error BadNonceKey();
    error LengthMismatch();

    modifier onlySelf() {
        if (msg.sender != address(this)) revert NotAuthorized();
        _;
    }

    constructor(IEntryPoint anEntryPoint) {
        _entryPoint = anEntryPoint;
        _disableInitializers();
    }

    receive() external payable {}

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    function initialize(bytes32 root, bytes32 pubSeed, uint8 height) external initializer {
        _setKey(root, pubSeed, height);
        emit QuantumAccountInitialized(_entryPoint, root, pubSeed, height);
    }

    // ---------------------------------------------------------------- execution

    function execute(address dest, uint256 value, bytes calldata func) external {
        _requireFromEntryPointOrSelf();
        _call(dest, value, func);
    }

    function executeBatch(address[] calldata dest, uint256[] calldata value, bytes[] calldata func) external {
        _requireFromEntryPointOrSelf();
        if (dest.length != func.length || (value.length != 0 && value.length != func.length)) revert LengthMismatch();
        for (uint256 i; i < dest.length; ++i) {
            _call(dest[i], value.length == 0 ? 0 : value[i], func[i]);
        }
    }

    // ---------------------------------------------------------------- validation

    function _validateNonce(uint256 nonce) internal view override {
        if (nonce >> 64 != 0) revert BadNonceKey();
    }

    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        override
        returns (uint256)
    {
        PQKey memory k = pqKey;
        if (userOp.signature.length < 32 * 73) return SIG_VALIDATION_FAILED;
        PQSig memory s = abi.decode(userOp.signature, (PQSig));

        uint256 leafCount = uint256(1) << k.height;
        if (s.leafIndex < k.nextLeaf || s.leafIndex >= leafCount) return SIG_VALIDATION_FAILED;
        if (s.authPath.length != k.height) return SIG_VALIDATION_FAILED;

        bool rotating = s.newRoot != bytes32(0);
        // The last leaf of a tree may only be spent together with a key rotation.
        if (s.leafIndex == leafCount - 1 && !rotating) return SIG_VALIDATION_FAILED;
        if (rotating && (s.newHeight < MIN_HEIGHT || s.newHeight > MAX_HEIGHT)) return SIG_VALIDATION_FAILED;

        bytes32 m = digest(userOpHash, s.leafIndex, s.newRoot, s.newPubSeed, s.newHeight);
        bytes32 leaf = WOTS.leafFromSig(k.pubSeed, s.leafIndex, m, s.wots);
        if (WOTS.rootFromPath(k.pubSeed, leaf, s.leafIndex, s.authPath) != k.root) return SIG_VALIDATION_FAILED;

        // Valid: burn this leaf (and every leaf before it).
        emit LeafConsumed(s.leafIndex);
        if (rotating) {
            _setKey(s.newRoot, s.newPubSeed, s.newHeight);
        } else {
            pqKey.nextLeaf = s.leafIndex + 1;
        }
        return SIG_VALIDATION_SUCCESS;
    }

    /// @notice The 32-byte message actually signed by the WOTS leaf.
    function digest(bytes32 userOpHash, uint32 leafIndex, bytes32 newRoot, bytes32 newPubSeed, uint8 newHeight)
        public
        view
        returns (bytes32)
    {
        PQKey memory k = pqKey;
        return keccak256(
            abi.encode(
                k.pubSeed,
                WOTS.adrs(WOTS.T_MSG, leafIndex, 0, 0),
                k.root,
                userOpHash,
                newRoot,
                newPubSeed,
                newHeight
            )
        );
    }

    /// @notice One-time signatures cannot safely back off-chain ERC-1271
    ///         signatures (leaf use would not be recorded), so they are refused.
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }

    function remainingSignatures() external view returns (uint256) {
        PQKey memory k = pqKey;
        return (uint256(1) << k.height) - k.nextLeaf;
    }

    // ---------------------------------------------------------------- internals

    function _setKey(bytes32 root, bytes32 pubSeed, uint8 height) internal {
        if (height < MIN_HEIGHT || height > MAX_HEIGHT || root == bytes32(0)) revert BadHeight();
        pqKey = PQKey({root: root, pubSeed: pubSeed, nextLeaf: 0, height: height});
        emit KeyRotated(root, pubSeed, height);
    }

    function _requireFromEntryPointOrSelf() internal view {
        if (msg.sender != address(entryPoint()) && msg.sender != address(this)) revert NotAuthorized();
    }

    function _call(address target, uint256 value, bytes memory data) internal {
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /// @dev Upgrades (e.g. to Falcon once Base ships a precompile) require a PQ-signed op.
    function _authorizeUpgrade(address) internal view override onlySelf {}

    // Deposit helpers
    function getDeposit() public view returns (uint256) {
        return entryPoint().balanceOf(address(this));
    }

    function addDeposit() public payable {
        entryPoint().depositTo{value: msg.value}(address(this));
    }
}
