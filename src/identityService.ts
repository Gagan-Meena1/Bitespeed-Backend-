// src/identityService.ts
// This is the BRAIN of the application.
// All the logic for linking/merging contacts lives here.

import prisma from "./prismaClient";
import { Contact, ContactResponse } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// MAIN FUNCTION - called by the controller
// ─────────────────────────────────────────────────────────────────────────────

export async function identifyContact(
  email: string | null | undefined,
  phoneNumber: string | null | undefined
): Promise<ContactResponse> {

  // Normalize: treat empty string same as null
  const cleanEmail = email?.trim() || null;
  const cleanPhone = phoneNumber?.toString().trim() || null;

  // ── STEP 1: Find all existing contacts that match the incoming email OR phone
  const matchingContacts = await findMatchingContacts(cleanEmail, cleanPhone);

  // ── STEP 2: No matches at all → brand new customer!
  if (matchingContacts.length === 0) {
    const newContact = await createPrimaryContact(cleanEmail, cleanPhone);
    return buildResponse([newContact]);
  }

  // ── STEP 3: We have matches. Find all "primary" contacts among them.
  // A contact is primary if its own linkPrecedence is "primary"
  // OR if it's secondary, its parent (linkedId) is a primary
  const allLinkedContacts = await fetchEntireCluster(matchingContacts);

  // ── STEP 4: Get all primaries in this cluster
  const primaries = allLinkedContacts.filter(c => c.linkPrecedence === "primary");

  // ── STEP 5: If there are TWO different primaries, we need to MERGE them!
  // Example: email matches primary A, phone matches primary B
  // → The older one stays primary, newer one becomes secondary
  let truePrimary: Contact;

  if (primaries.length > 1) {
    // Sort by createdAt ascending → oldest is first
    primaries.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    truePrimary = primaries[0]; // oldest stays as primary

    // All other primaries must be demoted to secondary
    const primariesToDemote = primaries.slice(1);
    await demotePrimariesToSecondary(primariesToDemote, truePrimary.id);
  } else {
    truePrimary = primaries[0];
  }

  // ── STEP 6: Re-fetch the entire cluster after potential merges
  const finalCluster = await fetchClusterByPrimaryId(truePrimary.id);

  // ── STEP 7: Check if incoming request has NEW info not already in the cluster
  // If yes → create a new secondary contact
  const hasNewInfo = checkForNewInfo(finalCluster, cleanEmail, cleanPhone);

  if (hasNewInfo) {
    await createSecondaryContact(cleanEmail, cleanPhone, truePrimary.id);
    // Re-fetch again to include the newly created secondary
    const updatedCluster = await fetchClusterByPrimaryId(truePrimary.id);
    return buildResponse(updatedCluster);
  }

  return buildResponse(finalCluster);
}


// ─────────────────────────────────────────────────────────────────────────────
// HELPER FUNCTIONS (each does one small job)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find contacts that directly match the email OR phone from the request
 */
async function findMatchingContacts(
  email: string | null,
  phone: string | null
): Promise<Contact[]> {
  const conditions = [];
  if (email) conditions.push({ email });
  if (phone) conditions.push({ phoneNumber: phone });

  if (conditions.length === 0) return [];

  return prisma.contact.findMany({
    where: {
      OR: conditions,
      deletedAt: null, // ignore soft-deleted contacts
    },
  });
}

/**
 * Given some matching contacts, fetch the ENTIRE cluster they belong to.
 * A cluster = the primary contact + all its secondaries.
 *
 * Why do we need this? A match might be a secondary contact.
 * We need to find its primary first, then get all contacts under that primary.
 */
async function fetchEntireCluster(contacts: Contact[]): Promise<Contact[]> {
  // Collect all primary IDs we need to look up
  const primaryIds = new Set<number>();

  for (const contact of contacts) {
    if (contact.linkPrecedence === "primary") {
      primaryIds.add(contact.id);
    } else if (contact.linkedId) {
      primaryIds.add(contact.linkedId);
    }
  }

  // Fetch all contacts that are primary OR secondary to any of those primaries
  const allContacts = await prisma.contact.findMany({
    where: {
      OR: [
        { id: { in: [...primaryIds] } },
        { linkedId: { in: [...primaryIds] } },
      ],
      deletedAt: null,
    },
  });

  return allContacts;
}

/**
 * Fetch all contacts in a cluster by knowing the primary's ID
 */
async function fetchClusterByPrimaryId(primaryId: number): Promise<Contact[]> {
  return prisma.contact.findMany({
    where: {
      OR: [
        { id: primaryId },
        { linkedId: primaryId },
      ],
      deletedAt: null,
    },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Create a brand new primary contact (for first-time customers)
 */
async function createPrimaryContact(
  email: string | null,
  phoneNumber: string | null
): Promise<Contact> {
  return prisma.contact.create({
    data: {
      email,
      phoneNumber,
      linkPrecedence: "primary",
      linkedId: null,
    },
  });
}

/**
 * Create a secondary contact linked to an existing primary
 */
async function createSecondaryContact(
  email: string | null,
  phoneNumber: string | null,
  primaryId: number
): Promise<Contact> {
  return prisma.contact.create({
    data: {
      email,
      phoneNumber,
      linkPrecedence: "secondary",
      linkedId: primaryId,
    },
  });
}

/**
 * Demote newer primaries to secondary when two clusters get merged.
 * Also update all their existing secondaries to point to the true primary.
 */
async function demotePrimariesToSecondary(
  primariesToDemote: Contact[],
  truePrimaryId: number
): Promise<void> {
  for (const contact of primariesToDemote) {
    // 1. Demote the primary itself
    await prisma.contact.update({
      where: { id: contact.id },
      data: {
        linkPrecedence: "secondary",
        linkedId: truePrimaryId,
      },
    });

    // 2. Re-point all its existing secondaries to the true primary
    await prisma.contact.updateMany({
      where: { linkedId: contact.id },
      data: { linkedId: truePrimaryId },
    });
  }
}

/**
 * Check if the incoming request has information not already present in the cluster.
 * Returns true if there's new email or new phone not seen before in the cluster.
 */
function checkForNewInfo(
  cluster: Contact[],
  email: string | null,
  phone: string | null
): boolean {
  // If neither email nor phone provided, nothing new
  if (!email && !phone) return false;

  const existingEmails = new Set(cluster.map(c => c.email).filter(Boolean));
  const existingPhones = new Set(cluster.map(c => c.phoneNumber).filter(Boolean));

  const hasNewEmail = email ? !existingEmails.has(email) : false;
  const hasNewPhone = phone ? !existingPhones.has(phone) : false;

  // Only create secondary if there's new info AND at least one field matches existing
  // (if nothing matched, we wouldn't be here — that case is handled in STEP 2)
  return hasNewEmail || hasNewPhone;
}

/**
 * Build the final response object from a cluster of contacts.
 * Primary contact's email and phone come FIRST in the arrays.
 */
function buildResponse(cluster: Contact[]): ContactResponse {
  const primary = cluster.find(c => c.linkPrecedence === "primary")!;
  const secondaries = cluster.filter(c => c.linkPrecedence === "secondary");

  // Collect emails: primary's email first, then secondary emails (no duplicates)
  const emails: string[] = [];
  if (primary.email) emails.push(primary.email);
  for (const c of secondaries) {
    if (c.email && !emails.includes(c.email)) {
      emails.push(c.email);
    }
  }

  // Collect phones: primary's phone first, then secondary phones (no duplicates)
  const phoneNumbers: string[] = [];
  if (primary.phoneNumber) phoneNumbers.push(primary.phoneNumber);
  for (const c of secondaries) {
    if (c.phoneNumber && !phoneNumbers.includes(c.phoneNumber)) {
      phoneNumbers.push(c.phoneNumber);
    }
  }

  const secondaryContactIds = secondaries.map(c => c.id);

  return {
    primaryContatctId: primary.id, // intentional typo to match spec
    emails,
    phoneNumbers,
    secondaryContactIds,
  };
}