import crypto from 'crypto';
import { prisma } from './db';

/**
 * Verifies the integrity of the hash chain using encrypted payloads
 * This ensures the chain is valid without needing to decrypt the data
 * 
 * @param {string} userId - Optional: Verify chain for specific user
 * @returns {Promise<{valid: boolean, errors: Array, verifiedCount: number}>}
 */
export async function verifyLedgerIntegrity(userId = null) {
  const errors = [];
  let verifiedCount = 0;
  
  try {
    // Fetch all ledger entries, ordered by timestamp (or ID)
    const whereClause = userId ? { userId } : {};
    
    const ledgerEntries = await prisma.auditLog.findMany({
      where: whereClause,
      orderBy: { timestamp: 'asc' }, // Process in chronological order
      select: {
        id: true,
        userId: true,
        encrypted_payload: true,
        iv: true,
        signature: true,
        prev_hash: true,
        curr_hash: true,
        eventType: true,
        timestamp: true,
      },
    });

    if (ledgerEntries.length === 0) {
      return {
        valid: true,
        errors: [],
        verifiedCount: 0,
        message: 'No ledger entries found'
      };
    }

    let prevHash = "0"; // Genesis hash

    for (let i = 0; i < ledgerEntries.length; i++) {
      const entry = ledgerEntries[i];
      
      // 1. Verify previous hash linkage
      if (entry.prev_hash !== prevHash) {
        errors.push({
          entryId: entry.id,
          issue: 'Broken chain link',
          expected: prevHash,
          actual: entry.prev_hash,
          message: `Entry ${entry.id} has incorrect previous hash. Chain broken at position ${i}.`
        });
        // Continue checking but mark as invalid
      }

      // 2. Recalculate hash using ENCRYPTED payload (not decrypted)
      // This is the critical part - we hash the encrypted data, not plain JSON
      const calculatedHash = crypto
        .createHash('sha256')
        .update(
          entry.prev_hash + 
          entry.encrypted_payload + // ✅ Using encrypted payload
          entry.iv + 
          entry.signature
        )
        .digest('hex');

      // 3. Verify calculated hash matches stored hash
      if (calculatedHash !== entry.curr_hash) {
        errors.push({
          entryId: entry.id,
          issue: 'Hash mismatch',
          expected: calculatedHash,
          actual: entry.curr_hash,
          message: `Entry ${entry.id} hash verification failed. Data may have been tampered with.`
        });
      } else {
        verifiedCount++;
      }

      // 4. Update prevHash for next iteration
      prevHash = entry.curr_hash;
    }

    return {
      valid: errors.length === 0,
      errors,
      verifiedCount,
      totalEntries: ledgerEntries.length,
      message: errors.length === 0 
        ? `✅ All ${ledgerEntries.length} entries verified successfully`
        : `❌ Found ${errors.length} integrity issues out of ${ledgerEntries.length} entries`
    };

  } catch (error) {
    console.error('Hash verification error:', error);
    return {
      valid: false,
      errors: [{ issue: 'Verification failed', message: error.message }],
      verifiedCount: 0,
      totalEntries: 0
    };
  }
}

/**
 * Verifies a specific ledger entry's hash
 * @param {string} entryId - The audit log entry ID
 * @returns {Promise<{valid: boolean, error?: string}>}
 */
export async function verifySingleEntry(entryId) {
  try {
    const entry = await prisma.auditLog.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        userId: true,
        encrypted_payload: true,
        iv: true,
        signature: true,
        prev_hash: true,
        curr_hash: true,
      },
    });

    if (!entry) {
      return { valid: false, error: 'Entry not found' };
    }

    // Get previous entry to verify chain link
    const prevEntry = await prisma.auditLog.findFirst({
      where: {
        userId: entry.userId,
        curr_hash: entry.prev_hash,
      },
    });

    const prevHash = prevEntry?.curr_hash || "0";

    // Recalculate hash using ENCRYPTED payload
    const calculatedHash = crypto
      .createHash('sha256')
      .update(
        prevHash + 
        entry.encrypted_payload + // ✅ Encrypted payload
        entry.iv + 
        entry.signature
      )
      .digest('hex');

    const valid = calculatedHash === entry.curr_hash;
    
    return {
      valid,
      error: valid ? null : 'Hash mismatch - data may have been tampered with',
      calculatedHash,
      storedHash: entry.curr_hash,
    };
  } catch (error) {
    return { valid: false, error: error.message };
  }
}

/**
 * Verifies hash chain for a specific voter
 * @param {string} epicNumber - Voter's EPIC number
 * @returns {Promise<{valid: boolean, errors: Array, verifiedCount: number}>}
 */
export async function verifyVoterChain(epicNumber) {
  try {
    const user = await prisma.user.findUnique({
      where: { epic_number: epicNumber.toUpperCase() },
      select: { id: true },
    });

    if (!user) {
      return {
        valid: false,
        errors: [{ issue: 'User not found', message: `No user found with EPIC: ${epicNumber}` }],
        verifiedCount: 0,
      };
    }

    return await verifyLedgerIntegrity(user.id);
  } catch (error) {
    return {
      valid: false,
      errors: [{ issue: 'Verification failed', message: error.message }],
      verifiedCount: 0,
    };
  }
}