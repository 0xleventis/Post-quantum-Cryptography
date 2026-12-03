import { ethers } from "hardhat";
async function main() {
  const ep = await (await ethers.getContractFactory("EntryPoint")).deploy();
  const f = await (await ethers.getContractFactory("QuantumAccountFactory")).deploy(await ep.getAddress());
  console.log(JSON.stringify({ entryPoint: await ep.getAddress(), factory: await f.getAddress() }));
}
main().catch((e) => { console.error(e); process.exit(1); });
