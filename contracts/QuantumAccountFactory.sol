// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "@openzeppelin/contracts/utils/Create2.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import "./QuantumAccount.sol";

/// @title QuantumAccountFactory
/// @notice Deterministic (CREATE2) deployment of QuantumAccount proxies.
///         The address depends on the PQ key itself, so it is known (and can
///         receive funds) before deployment, and nobody can front-run the
///         deployment with a different key.
contract QuantumAccountFactory {
    QuantumAccount public immutable accountImplementation;

    event AccountCreated(address indexed account, bytes32 indexed root, bytes32 pubSeed, uint8 height);

    constructor(IEntryPoint entryPoint) {
        accountImplementation = new QuantumAccount(entryPoint);
    }

    function createAccount(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt)
        external
        returns (QuantumAccount ret)
    {
        address addr = accountAddress(root, pubSeed, height, salt);
        if (addr.code.length > 0) return QuantumAccount(payable(addr));
        ret = QuantumAccount(
            payable(new ERC1967Proxy{salt: _salt(root, pubSeed, height, salt)}(
                address(accountImplementation), _initData(root, pubSeed, height)
            ))
        );
        emit AccountCreated(address(ret), root, pubSeed, height);
    }

    function accountAddress(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt) public view returns (address) {
        return Create2.computeAddress(
            _salt(root, pubSeed, height, salt),
            keccak256(
                abi.encodePacked(
                    type(ERC1967Proxy).creationCode,
                    abi.encode(address(accountImplementation), _initData(root, pubSeed, height))
                )
            )
        );
    }

    function _salt(bytes32 root, bytes32 pubSeed, uint8 height, uint256 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(root, pubSeed, height, salt));
    }

    function _initData(bytes32 root, bytes32 pubSeed, uint8 height) private pure returns (bytes memory) {
        return abi.encodeCall(QuantumAccount.initialize, (root, pubSeed, height));
    }
}
