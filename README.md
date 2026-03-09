# Sample Hardhat Project


# EvictionVault — Refactored & Secured

A multi-signature vault with Merkle-based airdrop claims, a 1-hour timelock on all privileged transactions, and threshold-gated pause/unpause. The original single-file monolith has been decomposed into a modular project and all critical vulnerabilities have been fixed.

---

## Project Structure

```
contracts/
  interfaces/
    IEvictionVault.sol      # Public interface (vault-specific functions)
  base/
    VaultStorage.sol        # Shared storage layout (structs + state vars)
    MultiSigBase.sol        # Multi-sig lifecycle: submit → confirm → execute
  EvictionVault.sol         # Concrete implementation with all fixes applied
  legacy/
    vault.sol.bak           # Original monolith (kept for reference, not compiled)
test/
  EvictionVault.ts          # 8 positive Hardhat tests
foundry.toml                # Forge configuration
```

---

## Security Fixes

### 1. `setMerkleRoot` — Callable by Anyone

**Original:** any EOA could overwrite the Merkle root and let arbitrary addresses drain airdrop funds.

**Fix:** `setMerkleRoot` is now guarded by the `onlyViaMultisig` modifier, which requires `msg.sender == address(this)`. The only way to satisfy this is to submit an encoded `setMerkleRoot(root)` call as a multisig transaction, obtain the required number of owner confirmations, wait for the 1-hour timelock, and then execute — exactly the same process as any other privileged action.

---

### 2. `emergencyWithdrawAll` — Public Drain

**Original:** any address could call `emergencyWithdrawAll()` and transfer the entire contract balance to themselves.

**Fix:** same `onlyViaMultisig` guard as above. The function signature was also changed to `emergencyWithdrawAll(address payable recipient)` so the destination address is explicitly set in the multisig proposal rather than being `msg.sender`.

---

### 3. `pause` / `unpause` — Single-Owner Control

**Original:** any individual owner could pause or unpause the vault unilaterally, enabling a single compromised or rogue key to halt the protocol.

**Fix:** `pause()` / `unpause()` have been replaced with `votePause()` / `voteUnpause()`. Each owner may cast one vote per cycle; the action fires only when the accumulated votes reach the configured `threshold`. Votes are reset after each state transition. This requires the same level of consensus as any other multisig decision.

---

### 4. `receive()` — Uses `tx.origin`

**Original:** `receive()` credited `tx.origin` instead of `msg.sender`. If a contract forwarded ETH to the vault the funds would be attributed to the originating EOA rather than the forwarding contract, which is incorrect and exploitable.

**Fix:** `receive()` now uses `msg.sender` (same as `deposit()`).

---

### 5. `withdraw` & `claim` — Uses `.transfer`

**Original:** both functions used `.transfer()`, which forwards a hard-coded 2 300-gas stipend. This breaks when the recipient is a smart contract with any non-trivial `receive()` / `fallback()` logic.

**Fix:** both functions now use low-level `.call{value: amount}("")` and check the boolean return value. `ReentrancyGuard` (`nonReentrant` modifier) has been applied to all ETH-sending functions (`withdraw`, `claim`, `emergencyWithdrawAll`) to mitigate the extra re-entrancy surface introduced by `.call`.

---

### 6. Timelock Bypass When `threshold == 1`

**Original:** `submitTransaction` always set `executionTime = 0`. The timelock was only started inside `confirmTransaction` when `confirmations == threshold`. For a 1-of-n multisig the submitter's initial confirmation (counted in `submitTransaction`) already satisfied `threshold`, so `confirmTransaction` was never called and `executionTime` remained 0. The check `block.timestamp >= executionTime` evaluated to `block.timestamp >= 0`, which is always true — completely bypassing the timelock.

**Fix (MultiSigBase.submitTransaction):** if `threshold <= 1`, `executionTime` is set to `block.timestamp + TIMELOCK_DURATION` immediately inside `submitTransaction`, before the function returns. A matching guard `require(txn.executionTime > 0)` in `executeTransaction` provides an explicit safety net.

---

### Bonus: `verifySignature` — Incorrect Library Call

**Original:** called `MerkleProof.recover(messageHash, signature)`, which does not exist on OpenZeppelin's `MerkleProof` library — this would cause a compilation failure.

**Fix:** imported `ECDSA` from OpenZeppelin and replaced the call with `ECDSA.recover(messageHash, signature)`.

---

## Build & Test

```bash
# Forge compilation
forge build

# Hardhat test suite (8 tests, all positive)
npx hardhat test test/EvictionVault.ts
```

Expected output:
```
  EvictionVault
    Deployment
       sets the correct owner and threshold
    Deposit
       tracks ETH deposited via deposit()
      tracks ETH sent directly to receive()
    Withdraw
      returns ETH to the depositor
    Multi-sig + Timelock
      ✔ executes an ETH transfer after the timelock elapses
    Merkle Claim
       allows a whitelisted address to claim after root is set via multisig
    Pause / Unpause
       pauses and unpauses the vault when threshold votes are reached
    Emergency Withdraw
       drains the vault to a recipient only through multisig

  8 passing

