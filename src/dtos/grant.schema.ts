import { z } from 'zod';

export const grantBodySchema = z
  .object({
    navNodeId: z.string().uuid(),
    level: z.union([
      z.literal(100),
      z.literal(300),
      z.literal(500),
      z.literal(800),
      z.literal(1000),
    ]),
  })
  .strict();
