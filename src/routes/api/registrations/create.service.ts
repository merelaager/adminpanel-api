import { v4 as uuidv4 } from "uuid";
import type { Transporter } from "nodemailer";
import type { FastifyBaseLogger } from "fastify";
import { type Child, Prisma } from "#app/generated/prisma/client";

import prisma from "#app/lib/prisma";
import MailService from "#app/services/mail.service";
import { SENIORITY_DISCOUNTS, SHIFT_PRICES } from "#app/constants/pricing";

import type {
  CreateRegistrationData,
  EmailReceiptInfo,
} from "./registrations.schemas";

const validateDate = (year: number, month: number, date: number) => {
  if (month < 0 || month > 11 || date < 0) return false;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return date <= daysInMonth;
};

type IDCodeParseResult = { error: string } | { sex: "M" | "F"; dob: string };

export const parseIdCode = (code: string): IDCodeParseResult => {
  if (code.length !== 11 || !/^\d+$/.test(code)) {
    return { error: "ID code must be 11 digits long" };
  }

  if (code[0] !== "5" && code[0] !== "6") {
    return { error: "Child's ID code must start with 5 or 6" };
  }
  const birthYear = parseInt(`20${code[1]}${code[2]}`, 10);
  const birthMonth = parseInt(`${code[3]}${code[4]}`, 10);
  const birthDate = parseInt(`${code[5]}${code[6]}`, 10);

  // Month for the Date constructor.
  const birthMonthIndex = birthMonth - 1;

  if (!validateDate(birthYear, birthMonthIndex, birthDate)) {
    return { error: "ID code does not contain a valid date of birth" };
  }

  const dob = new Date(
    Date.UTC(birthYear, birthMonthIndex, birthDate),
  ).toISOString();

  // TODO: check the ID code checksum.
  // Counterpoint: on rare occasions, legal ID codes have invalid checksums.

  const sex: "M" | "F" = code[0] === "5" ? "M" : "F";
  return { sex, dob };
};

export const computePrice = (shiftNr: number, isOld: boolean) => {
  // This should never happen.
  if (shiftNr < 1 || shiftNr > SHIFT_PRICES.length) {
    return -1;
  }

  // The shift number is 1-indexed.
  let price = SHIFT_PRICES[shiftNr - 1];
  if (isOld) price -= SENIORITY_DISCOUNTS[shiftNr - 1];
  return price;
};

export type CreateRegistrationsResult =
  | { status: "bad-request"; failData: Record<string, string> }
  | { status: "db-error" }
  | { status: "created"; registrationId: string };

class RegistrationValidationError extends Error {
  constructor(public failData: Record<string, string>) {
    super("Registration validation failed");
    this.name = "RegistrationValidationError";
  }
}

export const createRegistrations = async (
  registrations: CreateRegistrationData[],
  currentOrder: number,
  mailer: Transporter,
  appUrl: string,
  log: FastifyBaseLogger,
): Promise<CreateRegistrationsResult> => {
  const registrationId = uuidv4();

  const registrationEntries: Prisma.RegistrationCreateManyInput[] = [];

  // Helpers for email receipts.
  const camperBasicInfo: EmailReceiptInfo[] = [];
  const registrationEmailChoices: boolean[] = [];

  try {
    await prisma.$transaction(async (tx) => {
      for (const [index, entry] of registrations.entries()) {
        let { sex, dob } = entry;

        // The ID code takes priority over explicit sex and birthday info.
        if (entry.idCode) {
          const parsedData = parseIdCode(entry.idCode);
          if ("error" in parsedData) {
            throw new RegistrationValidationError({
              [`[${index}].idCode`]: parsedData.error,
            });
          }

          // Override the sex and birthday info even if set.
          sex = parsedData.sex;
          dob = parsedData.dob;
        } else if (sex === undefined || dob === undefined) {
          // These should not be undefined since the request body has been validated.
          // But check in any case.
          const failData: { [key: string]: string } = {};
          if (!sex) failData[`[${index}].sex`] = "property is required";
          if (!dob) failData[`[${index}].dob`] = "property is required";

          throw new RegistrationValidationError(failData);
        }

        const childName = entry.name.trim().replace(/\s+/g, " ");
        const birthYear = new Date(dob).getUTCFullYear();
        const idCode = entry.idCode ? entry.idCode : null;

        let childInstance: Child | null;

        if (idCode !== null) {
          childInstance = await tx.child.findUnique({
            where: { idCode },
          });

          if (childInstance !== null) {
            if (childInstance.name !== childName) {
              log.warn(
                {
                  regId: registrationId,
                  childId: childInstance.id,
                  storedName: childInstance.name,
                  submittedName: childName,
                },
                "Submitted name differs from the stored child name",
              );
            }

            // This should never happen, but better safe than sorry!
            if (
              childInstance.birthYear &&
              childInstance.birthYear !== birthYear
            ) {
              log.warn(
                { idCode: entry.idCode, childId: childInstance.id },
                "ID code matches an existing child but the birth year is different",
              );
            }
          }
        } else {
          childInstance = await tx.child.findFirst({
            where: {
              name: childName,
              sex,
              OR: [{ birthYear }, { birthYear: null }],
            },
            // Prefer exact matches to partial ones (empty birth year).
            orderBy: [{ birthYear: "desc" }, { id: "asc" }],
          });
        }

        const knownChild = childInstance !== null;

        // If no child instance was found, assume that the child is not known
        // and create a new entry. If this was inaccurate, we can later fix it
        // manually by reconnecting the registration to an existing child.
        if (childInstance === null) {
          childInstance = await tx.child.create({
            data: { name: childName, sex, birthYear, idCode },
          });
        }

        // TODO: check that the shift number exists.
        const isOld = !entry.isNew;

        // TODO: get rid of this check once shift number checking is implemented.
        // Here we know that the priceToPay must exist, as we compute it.
        let priceToPay = computePrice(entry.shiftNr, isOld);
        if (priceToPay < 0) {
          priceToPay = 360;
          log.error({ entry }, "Invalid shift identifier");
        }

        const registrationEntry: Prisma.RegistrationCreateManyInput = {
          regOrder: currentOrder,
          regId: registrationId,
          childId: childInstance.id,
          idCode: entry.idCode || null,
          shiftNr: entry.shiftNr,
          isOld: isOld,
          birthday: dob,
          tsSize: entry.shirtSize,
          addendum: entry.addendum?.trim() || null,
          road: entry.road.trim(),
          city: entry.city.trim(),
          county: entry.county.trim(),
          country: entry.country.trim(),
          contactName: entry.contactName.trim(),
          contactNumber: entry.contactNumber.trim(),
          contactEmail: entry.contactEmail.trim(),
          backupTel: entry.backupTel?.trim() || null,
          priceToPay: priceToPay,
        };

        // Do not double include the child in the list for that shift.
        // However, we must not leak whether the child is already in the list.
        if (knownChild) {
          const existingRegistration = await tx.registration.findFirst({
            where: {
              childId: childInstance.id,
              shiftNr: entry.shiftNr,
              contactEmail: entry.contactEmail.trim(),
              visible: true,
            },
          });
          if (existingRegistration !== null) {
            registrationEntry.visible = false;
          }
        }

        registrationEntries.push(registrationEntry);
        camperBasicInfo.push({
          name: entry.name,
          shiftNr: entry.shiftNr,
          contactEmail: entry.contactEmail,
          registrationId: registrationId,
        });
        registrationEmailChoices.push(entry.sendEmail ?? false);
      }

      await tx.registration.createMany({
        data: registrationEntries,
      });
    });
  } catch (err) {
    if (err instanceof RegistrationValidationError) {
      return { status: "bad-request", failData: err.failData };
    }
    log.error({ err }, "Failed to create registrations");
    return { status: "db-error" };
  }

  if (registrationEmailChoices.includes(true)) {
    await sendRegistrationEmails(
      camperBasicInfo,
      registrationEmailChoices,
      mailer,
      appUrl,
      log,
    );
  }

  return { status: "created", registrationId };
};

const sendRegistrationEmails = async (
  registrations: EmailReceiptInfo[],
  emailChoices: boolean[],
  mailer: Transporter,
  appUrl: string,
  log: FastifyBaseLogger,
) => {
  // Group children by email.
  const childContacts: {
    [key: string]: EmailReceiptInfo[];
  } = {};

  // Determine which children to send an email about.
  // The API allows specifying that an email should not
  // be sent for a particular registration.
  for (const [index, registration] of registrations.entries()) {
    if (!emailChoices[index]) continue;

    const { contactEmail } = registration;
    if (!(contactEmail in childContacts)) {
      childContacts[contactEmail] = [registration];
    } else {
      childContacts[contactEmail].push(registration);
    }
  }

  const mailService = new MailService(mailer, appUrl);

  for (const [email, entries] of Object.entries(childContacts)) {
    try {
      await mailService.sendRegistrationReceipt(entries, email);
    } catch (err) {
      log.error({ err, email }, "Failed to send registration receipt email");
    }
  }
};
