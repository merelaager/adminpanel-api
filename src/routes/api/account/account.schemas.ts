import { Type } from "@sinclair/typebox";

export const PasswordResetRequestSchema = Type.Object({
  email: Type.String({ format: "email" }),
});

export const PasswordResetConfirmSchema = Type.Object({
  token: Type.String(),
  password: Type.String(),
});
