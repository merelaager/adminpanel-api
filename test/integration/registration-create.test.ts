import { TEST_REGISTRATION_API_KEY } from "../helpers/test-env";
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

import { build } from "../helpers/build";
import { resetDb, prisma } from "../helpers/db";
import { createShiftInfo } from "../helpers/fixtures";
import { captureMail } from "../helpers/mail";
import { computePrice } from "#app/constants/pricing";

interface CreateResponse {
  status: string;
  data: { registrationId?: string } & Record<string, unknown>;
}

let app: FastifyInstance;

const entry = (overrides: Record<string, unknown>) => ({
  name: "Test Child",
  shiftNr: 1,
  isNew: true,
  shirtSize: "M",
  road: "Road 1",
  city: "City",
  county: "County",
  country: "Eesti",
  contactName: "Parent",
  contactEmail: "parent@test.invalid",
  contactNumber: "5551111",
  ...overrides,
});

const post = (payload: unknown[]) =>
  app.inject({
    method: "POST",
    url: "/api/registrations",
    headers: { authorization: `Bearer ${TEST_REGISTRATION_API_KEY}` },
    payload,
  });

// Registers one child and returns the stored registration with its child.
const register = async (overrides: Record<string, unknown>) => {
  const res = await post([entry(overrides)]);
  assert.equal(res.statusCode, 201);
  return prisma.registration.findFirstOrThrow({
    where: { regId: res.json<CreateResponse>().data.registrationId },
    include: { child: true },
  });
};

before(async () => {
  await resetDb();
  await createShiftInfo(1);
  await createShiftInfo(2);
  app = await build();
});

after(async () => {
  await app.close();
});

void test("a new child is created from the ID code", async () => {
  const idCode = "51501020003"; // male, 2015-01-02
  const reg = await register({ name: "New Child", idCode });

  assert.equal(reg.child.idCode, idCode);
  assert.equal(reg.child.sex, "M");
  assert.equal(reg.child.birthYear, 2015);
  assert.equal(reg.isOld, false);
  assert.equal(reg.priceToPay, computePrice(1, false));
});

void test("a known ID code links to the child and keeps the stored name", async () => {
  const idCode = "51401010001";
  const child = await prisma.child.create({
    data: { name: "Stored Name", sex: "M", birthYear: 2014, idCode },
  });

  const reg = await register({ name: "Other Name", idCode });
  assert.equal(reg.childId, child.id);
  assert.equal(reg.child.name, "Stored Name");
  assert.equal(reg.childName, "Other Name");
});

void test("an unknown ID code creates a new child even if the details match", async () => {
  const child = await prisma.child.create({
    data: { name: "Same Details", sex: "M", birthYear: 2015 },
  });

  const reg = await register({ name: "Same Details", idCode: "51501020014" });
  assert.notEqual(reg.childId, child.id);
});

void test("without an ID code, the birth year must match", async () => {
  const child = await prisma.child.create({
    data: { name: "Same Name", sex: "F", birthYear: 2015 },
  });
  const details = { name: "Same Name", sex: "F" };

  const same = await register({ ...details, dob: "2015-01-02T00:00:00Z" });
  assert.equal(same.childId, child.id);

  const different = await register({ ...details, dob: "2012-01-02T00:00:00Z" });
  assert.notEqual(different.childId, child.id);
  assert.equal(different.child.birthYear, 2012);
});

void test("an unknown birth year matches, but an exact one is preferred", async () => {
  const details = { name: "Unknown Year", sex: "M" } as const;
  const submitted = { ...details, dob: "2015-01-02T00:00:00Z" };

  const unknown = await prisma.child.create({ data: details });
  assert.equal((await register(submitted)).childId, unknown.id);

  const exact = await prisma.child.create({
    data: { ...details, birthYear: 2015 },
  });
  assert.equal((await register(submitted)).childId, exact.id);
});

void test("a repeat is hidden only for the same shift and contact email", async () => {
  const child = { name: "Repeated Child", idCode: "51306150007" };

  assert.equal((await register(child)).visible, true);
  assert.equal((await register(child)).visible, false);
  assert.equal((await register({ ...child, shiftNr: 2 })).visible, true);

  const otherEmail = { ...child, contactEmail: "other@test.invalid" };
  assert.equal((await register(otherEmail)).visible, true);
});

void test("one invalid entry rejects the whole submission", async () => {
  const res = await post([
    entry({ name: "Valid Sibling", idCode: "51501020025" }),
    entry({ name: "Invalid Sibling", idCode: "51513020003" }), // month 13
  ]);
  assert.equal(res.statusCode, 400);
  assert.ok("[1].idCode" in res.json<CreateResponse>().data);

  const saved = await prisma.child.count({ where: { name: "Valid Sibling" } });
  assert.equal(saved, 0);
});

void test("sex and dob are required without an ID code", async () => {
  const res = await post([entry({})]);
  assert.equal(res.statusCode, 400);

  const { data } = res.json<CreateResponse>();
  assert.ok("[0].sex" in data);
  assert.ok("[0].dob" in data);
});

void test("more than four entries are rejected", async () => {
  const child = entry({ sex: "M", dob: "2015-01-02T00:00:00Z" });
  const res = await post(Array.from({ length: 5 }, () => child));
  assert.equal(res.statusCode, 400);
});

void test("later submissions get a higher regOrder", async () => {
  const child = { sex: "M", dob: "2015-01-02T00:00:00Z" };
  const first = await register({ ...child, name: "First" });
  const second = await register({ ...child, name: "Second" });
  assert.ok(second.regOrder > first.regOrder);
});

void test("each contact gets one email about their own children", async () => {
  const mail = captureMail(app);
  const child = { sex: "M", dob: "2015-01-02T00:00:00Z", sendEmail: true };
  const other = { ...child, contactEmail: "other@test.invalid" };

  const res = await post([
    entry({ ...child, name: "First Sibling" }),
    entry({ ...child, name: "Second Sibling", shiftNr: 2 }),
    entry({ ...other, name: "Other Child" }),
    entry({ ...other, name: "Unannounced Child", sendEmail: false }),
  ]);
  assert.equal(res.statusCode, 201);

  assert.equal(mail.sent.length, 2);
  const [siblings, single] = mail.sent;
  assert.equal(siblings.to, "parent@test.invalid");
  assert.deepEqual(siblings.cc, ["boss1@test.invalid", "boss2@test.invalid"]);
  assert.match(siblings.html as string, /First Sibling/);
  assert.match(siblings.html as string, /Second Sibling/);
  assert.doesNotMatch(siblings.html as string, /Other Child/);

  assert.equal(single.to, "other@test.invalid");
  assert.match(single.html as string, /Other Child/);
  assert.doesNotMatch(single.html as string, /Unannounced Child/);
});

void test("a failed email does not fail the registration", async (t) => {
  const sendMail = t.mock.method(app.mailer, "sendMail", () =>
    Promise.reject(new Error("mail server down")),
  );

  const details = { sex: "M", dob: "2015-01-02T00:00:00Z", sendEmail: true };
  await register({ ...details, name: "Unlucky Child" });
  assert.equal(sendMail.mock.callCount(), 1);
});
