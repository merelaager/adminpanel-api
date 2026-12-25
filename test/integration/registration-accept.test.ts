import "../helpers/test-env";
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

import { build } from "../helpers/build";
import { resetDb, prisma } from "../helpers/db";
import {
  createShiftInfo,
  createUser,
  createChildWithRegistration,
  loginAs,
} from "../helpers/fixtures";

let app: FastifyInstance;
let cookie = "";

before(async () => {
  await resetDb();
  await createShiftInfo(1);
  await createShiftInfo(2);
  await createUser({
    username: "boss",
    roles: [
      { shiftNr: 1, roleName: "boss" },
      { shiftNr: 2, roleName: "boss" },
    ],
  });
  app = await build();
  cookie = await loginAs(app, "boss");
});

after(async () => {
  await app.close();
});

const setRegistered = async (regId: number, isRegistered: boolean) => {
  const res = await app.inject({
    method: "PATCH",
    url: `/api/registrations/${regId}`,
    headers: { cookie },
    payload: { isRegistered },
  });
  return res.statusCode;
};

void test("a child can be accepted only once per shift", async () => {
  const { registration: first } = await createChildWithRegistration({
    name: "Registered Twice",
    shiftNr: 1,
  });
  const copyTo = (shiftNr: number) =>
    prisma.registration.create({
      data: { ...first, id: undefined, shiftNr },
    });
  const duplicate = await copyTo(1);
  const otherShift = await copyTo(2);

  assert.equal(await setRegistered(first.id, true), 204);
  assert.equal(await setRegistered(duplicate.id, true), 409);
  assert.equal(await setRegistered(otherShift.id, true), 204);

  const { isRegistered } = await prisma.registration.findUniqueOrThrow({
    where: { id: duplicate.id },
  });
  assert.equal(isRegistered, false);

  // Accepting an accepted registration again changes nothing.
  assert.equal(await setRegistered(first.id, true), 204);

  // One registration can be traded for the other.
  assert.equal(await setRegistered(first.id, false), 204);
  assert.equal(await setRegistered(duplicate.id, true), 204);
});
