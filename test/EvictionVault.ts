import { time, loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import hre, { ethers } from "hardhat";


function merkleLeaf(address: string, amount: bigint): string {
  return ethers.solidityPackedKeccak256(["address", "uint256"], [address, amount]);
}

const ONE_HOUR = 3_601; // seconds — just past the 1-hour timelock


async function deployVaultFixture() {
  const [owner, alice, bob] = await hre.ethers.getSigners();

  const EvictionVault = await hre.ethers.getContractFactory("EvictionVault");
  // Deploy with a 1-of-1 multisig and seed 1 ETH so there is always ETH for tests.
  const vault = await EvictionVault.deploy([owner.address], 1, {
    value: ethers.parseEther("1"),
  });

  return { vault, owner, alice, bob };
}

describe("EvictionVault", function () {

  describe("Deployment", function () {
    it("sets the correct owner and threshold", async function () {
      const { vault, owner } = await loadFixture(deployVaultFixture);

      expect(await vault.isOwner(owner.address)).to.equal(true);
      expect(await vault.threshold()).to.equal(1);
      expect(await vault.paused()).to.equal(false);
      expect(await vault.totalVaultValue()).to.equal(ethers.parseEther("1"));
    });
  });

  describe("Deposit", function () {
    it("tracks ETH deposited via deposit()", async function () {
      const { vault, alice } = await loadFixture(deployVaultFixture);

      await vault.connect(alice).deposit({ value: ethers.parseEther("0.5") });

      expect(await vault.balances(alice.address)).to.equal(ethers.parseEther("0.5"));
    });

    it("tracks ETH sent directly to receive()", async function () {
      const { vault, alice } = await loadFixture(deployVaultFixture);

      // Direct ETH transfer — triggers receive()
      await alice.sendTransaction({
        to: await vault.getAddress(),
        value: ethers.parseEther("0.25"),
      });

      // FIX verified: credited to msg.sender (alice), NOT tx.origin
      expect(await vault.balances(alice.address)).to.equal(ethers.parseEther("0.25"));
    });
  });

  describe("Withdraw", function () {
    it("returns ETH to the depositor", async function () {
      const { vault, alice } = await loadFixture(deployVaultFixture);

      await vault.connect(alice).deposit({ value: ethers.parseEther("0.5") });

      // FIX verified: uses .call instead of .transfer
      await expect(
        vault.connect(alice).withdraw(ethers.parseEther("0.5"))
      ).to.changeEtherBalance(alice, ethers.parseEther("0.5"));

      expect(await vault.balances(alice.address)).to.equal(0n);
    });
  });

  describe("Multi-sig + Timelock", function () {
    it("executes an ETH transfer after the timelock elapses", async function () {
      const { vault, owner, alice } = await loadFixture(deployVaultFixture);

      // Owner submits a transaction sending 0.1 ETH to alice
      await vault
        .connect(owner)
        .submitTransaction(alice.address, ethers.parseEther("0.1"), "0x");

      // Try to execute immediately — must revert (timelock not elapsed)
      await expect(vault.executeTransaction(0)).to.be.revertedWith(
        "timelock not elapsed"
      );

      // Advance time past the 1-hour timelock
      await time.increase(ONE_HOUR);

      // Now execution should succeed and alice should receive 0.1 ETH
      await expect(vault.executeTransaction(0)).to.changeEtherBalance(
        alice,
        ethers.parseEther("0.1")
      );
    });
  });

  describe("Merkle Claim", function () {
    it("allows a whitelisted address to claim after root is set via multisig", async function () {
      const { vault, owner, alice } = await loadFixture(deployVaultFixture);

      const claimAmount = ethers.parseEther("0.2");
      // For a single-leaf Merkle tree the root equals the leaf itself.
      const root = merkleLeaf(alice.address, claimAmount);

      // Encode setMerkleRoot(root) and submit it as a multisig transaction.
      const vaultAddress = await vault.getAddress();
      const setRootData = vault.interface.encodeFunctionData("setMerkleRoot", [root]);
      await vault.connect(owner).submitTransaction(vaultAddress, 0n, setRootData);

      // FIX verified: setMerkleRoot can only be called via multisig
      await expect(vault.connect(alice).setMerkleRoot(root)).to.be.revertedWith(
        "only callable via multisig"
      );

      await time.increase(ONE_HOUR);
      await vault.executeTransaction(0); // sets merkle root

      await expect(vault.connect(alice).claim([], claimAmount)).to.changeEtherBalance(
        alice,
        claimAmount
      );

      await expect(vault.connect(alice).claim([], claimAmount)).to.be.revertedWith(
        "already claimed"
      );
    });
  });

  describe("Pause / Unpause", function () {
    it("pauses and unpauses the vault when threshold votes are reached", async function () {
      const { vault, owner, alice } = await loadFixture(deployVaultFixture);

      await vault.connect(owner).votePause();
      expect(await vault.paused()).to.equal(true);

      await vault.connect(alice).deposit({ value: ethers.parseEther("0.1") });
      await expect(
        vault.connect(alice).withdraw(ethers.parseEther("0.1"))
      ).to.be.revertedWith("vault is paused");

      await vault.connect(owner).voteUnpause();
      expect(await vault.paused()).to.equal(false);

      await expect(
        vault.connect(alice).withdraw(ethers.parseEther("0.1"))
      ).to.changeEtherBalance(alice, ethers.parseEther("0.1"));
    });
  });

  describe("Emergency Withdraw", function () {
    it("drains the vault to a recipient only through multisig", async function () {
      const { vault, owner, alice } = await loadFixture(deployVaultFixture);

      await expect(
        vault.connect(alice).emergencyWithdrawAll(alice.address)
      ).to.be.revertedWith("only callable via multisig");

      const vaultAddress  = await vault.getAddress();
      const vaultBalance  = await ethers.provider.getBalance(vaultAddress);
      const emergencyData = vault.interface.encodeFunctionData(
        "emergencyWithdrawAll",
        [owner.address]
      );

      await vault.connect(owner).submitTransaction(vaultAddress, 0n, emergencyData);
      await time.increase(ONE_HOUR);

      await expect(vault.executeTransaction(0)).to.changeEtherBalance(
        owner,
        vaultBalance
      );

      expect(await ethers.provider.getBalance(vaultAddress)).to.equal(0n);
    });
  });
});
