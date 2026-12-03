import { ethers, network } from "hardhat";

// Canonical ERC-4337 v0.7 EntryPoint (same address on Base and Base Sepolia)
const ENTRYPOINT_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

async function main() {
  if (network.name === "base" && process.env.I_HAVE_AN_AUDIT !== "yes") {
    throw new Error("Refusing mainnet deploy: set I_HAVE_AN_AUDIT=yes once the contracts are audited.");
  }
  const factory = await (await ethers.getContractFactory("QuantumAccountFactory")).deploy(ENTRYPOINT_V07);
  await factory.waitForDeployment();
  console.log(`network         ${network.name}`);
  console.log(`factory         ${await factory.getAddress()}`);
  console.log(`implementation  ${await factory.accountImplementation()}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
