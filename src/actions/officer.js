"use server";
import { prisma } from "@/lib/db";
import { sendToRelocationQueue } from "@/lib/rabbitmq";
import { revalidatePath } from "next/cache";

export async function fetchVoterByEPIC(epicNumber) {
  if (!epicNumber || typeof epicNumber !== 'string') {
    return { error: "Invalid EPIC number" };
  }
  const normalized = epicNumber.toUpperCase().trim();
  try {
    const voter = await prisma.user.findUnique({
      where: { epic_number: normalized },
      include: {
        relocationRequests: {
          where: { status: "PENDING" },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });
    if (!voter) return { error: "No voter found with this EPIC ID." };
    return { success: true, voter };
  } catch (error) {
    console.error("Fetch Error:", error);
    return { error: "Database connection failed." };
  }
}


export async function commitVoterUpdate(voterId, updateData) {
  try {
    let pendingReqId = null;
    let expectedVersion = undefined;

    // 1. Branch Logic: If voterId exists, this is a Relocation/Update
    if (voterId) {
      // Fetch current user to get version for CAS
      const currentVoter = await prisma.user.findUnique({
        where: { id: voterId },
        select: {
          id: true,
          version: true,
          epic_number: true,
          aadhaar_uid: true,
          firstName: true,
          lastName: true,
        },
      });

      if (!currentVoter) {
        return { error: "Voter not found" };
      }

      // Get current version for optimistic concurrency control
      expectedVersion = currentVoter.version;

      const pendingReq = await prisma.relocationRequest.findFirst({
        where: { voterId, status: "PENDING" },
      });

      if (pendingReq) pendingReqId = pendingReq.id;

      // Fill in missing identifiers from current voter
      if (!updateData.epic || !updateData.aadhaar) {
        updateData.epic = updateData.epic || currentVoter.epic_number;
        updateData.aadhaar = updateData.aadhaar || currentVoter.aadhaar_uid;
        updateData.firstName = updateData.firstName || currentVoter.firstName;
        updateData.lastName = updateData.lastName || currentVoter.lastName;
      }
    }

    // 2. Prepare the Event Packet
    const eventPacket = {
      type: voterId ? "IDENTITY_MIGRATION_COMMIT" : "OFFLINE_ENROLLMENT_COMMIT",
      version: 2.1,
      requestId: pendingReqId,
      voterId: voterId,
      expected_version: expectedVersion,
      payload: {
        firstName: updateData.firstName,
        lastName: updateData.lastName,

        // Now this will always be populated, even for updates
        epic: updateData.epic,
        aadhaar: updateData.aadhaar,

        constituency: updateData.constituency,
      },
      metadata: {
        fieldUnit: "402",
        timestamp: new Date().toISOString(),
      },
    };

    // 3. Dispatch to RabbitMQ
    console.log(
      "📦 [3] Dispatching Complete Packet:",
      JSON.stringify(eventPacket, null, 2)
    );

    const brokerResponse = await sendToRelocationQueue(eventPacket);
    if (!brokerResponse.success) {
      return { error: "Sync Error: RabbitMQ Broker unreachable." };
    }

    // 4. Update status ONLY if it was a relocation
    if (voterId && pendingReqId) {
      await prisma.relocationRequest.update({
        where: { id: pendingReqId },
        data: { status: "PROCESSING" },
      });
    }

    revalidatePath("/officer/update");
    revalidatePath("/officer/queue");
    return { success: true };
  } catch (error) {
    console.error("PIPELINE ERROR:", error);
    return { error: "Critical failure in commit pipeline." };
  }
}
