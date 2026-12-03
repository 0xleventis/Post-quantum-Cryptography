// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title WOTS / XMSS-style hash-based signature verification (Keccak-256)
/// @notice Post-quantum one-time signatures (Winternitz, w = 16) aggregated
///         under a Merkle tree so one account key covers 2^height signatures.
///         Security rests only on Keccak-256 preimage / second-preimage
///         resistance (~128-bit against a quantum adversary via Grover).
///
///         All hashes are "tweakable": H(pubSeed || adrs || data), where adrs
///         uniquely encodes the position of every hash call. This gives
///         domain separation and blocks multi-target attacks across leaves,
///         chains, and accounts (same idea as WOTS+ / SPHINCS+).
///
///         adrs = (type << 128) | (a << 64) | (b << 32) | c
///           type 0 chain step : a = leaf, b = chain index, c = step
///           type 1 leaf       : a = leaf
///           type 2 tree node  : a = height, b = node index
///           type 3 message    : a = leaf
library WOTS {
    uint256 internal constant W_MAX = 15; // w - 1
    uint256 internal constant LEN1 = 64; // 256-bit digest / 4 bits
    uint256 internal constant LEN = 67; // LEN1 + 3 checksum digits

    uint256 internal constant T_CHAIN = 0;
    uint256 internal constant T_LEAF = 1;
    uint256 internal constant T_TREE = 2;
    uint256 internal constant T_MSG = 3;

    function adrs(uint256 typ, uint256 a, uint256 b, uint256 c) internal pure returns (uint256) {
        return (typ << 128) | (a << 64) | (b << 32) | c;
    }

    /// @dev Base-16 digits of the message plus a 3-digit checksum.
    function digits(bytes32 m) internal pure returns (uint8[67] memory d) {
        uint256 csum;
        for (uint256 i; i < LEN1; ++i) {
            uint8 v = uint8(uint256(m) >> (252 - 4 * i)) & 0x0f;
            d[i] = v;
            csum += W_MAX - v;
        }
        // csum <= 64 * 15 = 960 < 16^3
        d[64] = uint8((csum >> 8) & 0x0f);
        d[65] = uint8((csum >> 4) & 0x0f);
        d[66] = uint8(csum & 0x0f);
    }

    /// @notice Recover the WOTS leaf (compressed public key) implied by a signature.
    function leafFromSig(bytes32 pubSeed, uint256 leafIndex, bytes32 m, bytes32[67] memory sig)
        internal
        pure
        returns (bytes32 leaf)
    {
        uint8[67] memory d = digits(m);
        bytes32[67] memory pk;
        assembly ("memory-safe") {
            let buf := mload(0x40)
            mstore(buf, pubSeed)
            let leafBits := shl(64, leafIndex)
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                let x := mload(add(sig, mul(i, 32)))
                let chainBits := or(leafBits, shl(32, i))
                for { let s := mload(add(d, mul(i, 32))) } lt(s, 15) { s := add(s, 1) } {
                    mstore(add(buf, 32), or(chainBits, s)) // type 0
                    mstore(add(buf, 64), x)
                    x := keccak256(buf, 96)
                }
                mstore(add(pk, mul(i, 32)), x)
            }
            // leaf = H(pubSeed || adrs(T_LEAF, leaf) || pk[0..66])
            mstore(add(buf, 32), or(shl(128, 1), leafBits))
            let dst := add(buf, 64)
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                mstore(add(dst, mul(i, 32)), mload(add(pk, mul(i, 32))))
            }
            leaf := keccak256(buf, add(64, mul(67, 32)))
        }
    }

    /// @notice Fold a leaf up its authentication path to the Merkle root.
    function rootFromPath(bytes32 pubSeed, bytes32 leaf, uint256 leafIndex, bytes32[] memory path)
        internal
        pure
        returns (bytes32 node)
    {
        node = leaf;
        uint256 idx = leafIndex;
        for (uint256 h; h < path.length; ++h) {
            uint256 parent = idx >> 1;
            uint256 ad = adrs(T_TREE, h + 1, parent, 0);
            node = (idx & 1) == 0
                ? keccak256(abi.encodePacked(pubSeed, ad, node, path[h]))
                : keccak256(abi.encodePacked(pubSeed, ad, path[h], node));
            idx = parent;
        }
    }
}
