import { z } from 'zod';

export const ZAccessAuthConfirmTextCodeRequestSchema = z.object({
  token: z.string().min(1),
  code: z
    .string()
    .trim()
    .regex(/^\d{4,10}$/, 'Enter the code from the text.'),
});

export const ZAccessAuthConfirmTextCodeResponseSchema = z.object({
  success: z.boolean(),
});

export type TAccessAuthConfirmTextCodeRequest = z.infer<typeof ZAccessAuthConfirmTextCodeRequestSchema>;
