// src/workers/ledgerWorker.js
const amqp = require("amqplib");
const { PrismaClient } = require("@prisma/client");
const crypto = require("crypto");
const { encryptPayload } = require('../lib/encryption');

const prisma = new PrismaClient();
const RABBITMQ_URL = process.env.RABBITMQ_URL || "amqp://localhost";
const QUEUE_NAME = "relocation_ledger_queue";
const DLQ_NAME = "relocation_ledger_queue_dlq";

async function startWorker() {
  const connection = await amqp.connect(RABBITMQ_URL);
  const channel = await connection.createChannel();

  // Assert Main Queue
  await channel.assertQueue(QUEUE_NAME, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": "",
      "x-dead-letter-routing-key": DLQ_NAME,
    },
  });

  // Assert DLQ (Safety Net)
  await channel.assertQueue(DLQ_NAME, { durable: true });

  channel.prefetch(10);
  console.log(" [*] Ledger Worker Active. Hybrid Mode (DB + DLQ Backup)");

  channel.consume(QUEUE_NAME, async (msg) => {
    if (!msg) return;

    let event;
    try {
      event = JSON.parse(msg.content.toString());
    } catch (e) {
      console.error("Malformed JSON, dropping packet");
      channel.nack(msg, false, false); // Send to DLQ
      return;
    }

    const normalizedEpic = event.payload?.epic?.toUpperCase();

    try {
      // --- MAIN TRANSACTION LOGIC ---
      await prisma.$transaction(async (tx) => {
        // 1. Fetch User
        const existingUser = await tx.user.findUnique({
          where: { epic_number: normalizedEpic },
          include: { auditLogs: { orderBy: { timestamp: "desc" }, take: 1 } },
        });

        // 2. Version Check
        if (existingUser && event.expected_version !== undefined) {
          if (existingUser.version !== event.expected_version) {
            throw new Error(`VERSION_MISMATCH: Expected ${event.expected_version}, got ${existingUser.version}`);
          }
        }

        // 3. Crypto & Hashing
        const { encrypted, iv } = await encryptPayload(normalizedEpic, event.payload);
        const prevHash = existingUser?.auditLogs[0]?.curr_hash || "0";
        const currHash = crypto
          .createHash("sha256")
          .update(prevHash + encrypted + iv + (event.signature || ""))
          .digest("hex");

        // 4. Update User
        const updatedUser = await tx.user.upsert({
          where: { epic_number: normalizedEpic },
          update: {
            firstName: event.payload.firstName,
            lastName: event.payload.lastName,
            constituency: event.payload.constituency,
            aadhaar_uid: event.payload.aadhaar,
            version: { increment: 1 },
            status: "ACTIVE",
          },
          create: {
            epic_number: normalizedEpic,
            firstName: event.payload.firstName,
            lastName: event.payload.lastName,
            aadhaar_uid: event.payload.aadhaar,
            constituency: event.payload.constituency,
            version: 1,
            status: "ACTIVE",
            password_hash: "PENDING_CLAIM",
          },
        });

        // 5. Audit Log
        await tx.auditLog.create({
          data: {
            userId: updatedUser.id,
            eventType: event.type,
            encrypted_payload: encrypted,
            iv: iv,
            signature: event.signature || "SYSTEM_SIGNED",
            prev_hash: prevHash,
            curr_hash: currHash,
          },
        });
      });

      console.log(`✅ Success: ${normalizedEpic}`);
      channel.ack(msg);

    } catch (processError) {
      console.error(`❌ Processing Failed for ${normalizedEpic}:`, processError.message);

      // --- ERROR HANDLING STRATEGY ---
      try {
        // STRATEGY A: Try to write directly to ConflictLog Table
        // We use 'prisma' directly (not 'tx') because the main transaction failed/rolled back.
        await prisma.conflictLog.create({
          data: {
            epic_number: normalizedEpic || "UNKNOWN",
            original_payload: event,
            conflict_reason: processError.message.includes("VERSION_MISMATCH") 
              ? "VERSION_MISMATCH" 
              : "PROCESSING_ERROR",
            expected_version: event.expected_version || 0,
            actual_version: 0, // You might need a separate read to get this, or leave as 0
            status: "PENDING",
            error_message: processError.message
          }
        });

        console.log("📝 Conflict saved to DB for Admin UI");
        channel.ack(msg); // We handled the error by saving it to DB, so we remove from Queue.

      } catch (dbError) {
        // STRATEGY B: The DB is down or failing to write the log!
        console.error("🔥 CRITICAL: DB Write Failed. Sending to RabbitMQ DLQ.", dbError.message);
        
        // NACK with requeue=false sends it to the Dead Letter Queue configured in arguments
        channel.nack(msg, false, false); 
      }
    }
  });
}

process.on('SIGINT', async () => {
  await prisma.$disconnect();
  process.exit(0);
});

startWorker().catch(console.error);

//DO IT ON RABBITMQ DASHBOARD

// How to recover messages from DLQ (Disaster Recovery)
// Since you don't have a worker for the DLQ, you might ask: "How do I process the messages that end up in RabbitMQ DLQ if the DB crashes?"
// You don't need code for this. You use RabbitMQ Shovel (or the "Move Messages" feature).
// When your Database comes back online:
// Go to your RabbitMQ Management Dashboard (usually http://localhost:15672).
// Go to Queues -> relocation_ledger_queue_dlq.
// Select "Move Messages" (plugin) or simply use the "Get Message" feature to inspect them.
// Move them back to the main relocation_ledger_queue.
// Your existing ledgerWorker will pick them up again and process them (or log them as conflicts now that the DB is up).