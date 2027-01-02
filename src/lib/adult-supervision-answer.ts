import { z } from "zod";

import { ADULT_SUPERVISION_REASON_MAX } from "@/lib/adult-supervision-question";

/**
 * The answer to the question, as every door reads it from the body. An officer's is
 * their approval, so it carries back the nights they were shown and covers only those
 * (`INV-HOST-057`); a member's reason sends the booking on, whatever the nights are now.
 */
export const supervisionAnswerShape = {
  adultSupervisionReason: z.string().trim().min(1).max(ADULT_SUPERVISION_REASON_MAX).optional(),
  adultSupervisionShown: z.array(z.object({ name: z.string(), nights: z.array(z.string()) })).max(500).optional(),
};
export type SupervisionAnswer = z.infer<z.ZodObject<typeof supervisionAnswerShape>>;
