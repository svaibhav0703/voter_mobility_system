import amqp from "amqplib";

const RABBITMQ_URL = process.env.RABBITMQ_URL || "amqp://localhost";
const QUEUE_NAME = "relocation_ledger_queue";
const connection = await amqp.connect(RABBITMQ_URL);

export async function sendToRelocationQueue(payload) {
  try {
    const channel = await connection.createChannel();

    // Assert a durable queue (won't be lost if RabbitMQ restarts)
    await channel.assertQueue(QUEUE_NAME, { durable: true });

    // Send the versioned event packet
    channel.sendToQueue(QUEUE_NAME, Buffer.from(JSON.stringify(payload)), {
      persistent: true, // Message is saved to disk
    });

    console.log(" [x] Sent Packet to Queue:", payload.requestId);
    return { success: true };
  } catch (error) {
    console.error("RabbitMQ Error:", error);
    return { success: false, error: "Messaging Broker Offline" };
  } finally {
    if (connection) {
      setTimeout(() => {
        connection.close().catch(console.error);
      }, 500);
    }
  }
}
