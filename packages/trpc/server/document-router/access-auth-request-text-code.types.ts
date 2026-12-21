import { z } from 'zod';

export const ZAccessAuthRequestTextCodeRequestSchema = z.object({
  token: z.string().min(1),
});

export const ZAccessAuthRequestTextCodeResponseSchema = z.object({
  success: z.boolean(),
  expiresInSeconds: z.number().nullable(),
});

export type TAccessAuthRequestTextCodeRequest = z.infer<typeof ZAccessAuthRequestTextCodeRequestSchema>;
