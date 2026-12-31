"use client";

import { useRef, useState } from "react";
import type { BookingAttemptInput } from "@/lib/booking-create-attempt";
import type { BookingReply, RefusedBookingReply } from "../_lib/booking-create-refusals";
import { readQuestion, type AskedQuestion, type CapacityAnswer, type DeskPress, type HostingAnswer, type SupervisionAnswer } from "../_lib/desk-questions";
import { useDeskBookingPress } from "./use-desk-booking-press";

/** The question on the page. `changed`: the officer has answered it, about other facts. */
export type DeskQuestion = AskedQuestion & { changed: boolean };

/** A question with its own kind of answer: neither can be given for the other. */
export type GivenAnswer =
  | { question: Extract<DeskQuestion, { kind: "capacity" }>; answer: CapacityAnswer }
  | { question: Extract<DeskQuestion, { kind: "hosting" }>; answer: HostingAnswer }
  | { question: Extract<DeskQuestion, { kind: "supervision" }>; answer: SupervisionAnswer };

/**
 * The questions a create can be refused with, and the officer's answers to them
 * for the booking on the page (ALP-1146). The server asks one at a time and
 * keeps no answer, so a booking that meets both needs both sent together.
 *
 * AN ANSWER GOES OUT IN TWO WAYS ONLY: with the press of its own button, or in
 * reply to the same question asked again about the same facts. It is never sent
 * ahead of the question, because the server skips a check it has been sent the
 * answer to, and could then never say the facts had changed. `drop` forgets
 * everything once the page moves on to another booking, party, stay or step.
 */
export function useDeskQuestions() {
  const pressCreate = useDeskBookingPress();
  const [question, setQuestion] = useState<DeskQuestion | null>(null);
  const [reason, setReason] = useState("");
  const answersRef = useRef<Partial<Record<AskedQuestion["kind"], { facts: string | null; answer: GivenAnswer["answer"] }>>>({});

  /**
   * Sends a press and answers for the officer what they have already answered.
   * Each resend goes under the same key, which no answer is part of
   * (`INV-PAY-182`). Once the booking has left the page `drop` has forgotten the
   * answers, so nothing more is sent for it.
   */
  async function send(
    press: DeskPress,
    payload: Record<string, unknown>,
    shown: Omit<BookingAttemptInput, "key">,
    given: GivenAnswer | null,
  ): Promise<BookingReply> {
    if (given) answersRef.current[given.question.kind] = { facts: given.question.facts, answer: given.answer };
    else setQuestion(null);
    const resentFor = new Set<AskedQuestion["kind"]>();
    let answers = { ...given?.answer };
    for (;;) {
      const reply = await pressCreate({ ...payload, ...answers }, shown, press.action === "draft");
      if (reply.kind === "saved") return reply;
      const asked = readQuestion(reply, press);
      const known = asked ? answersRef.current[asked.kind] : undefined;
      if (!asked || !known || asked.facts === null || asked.facts !== known.facts) return reply;
      if (resentFor.has(asked.kind)) return reply;
      resentFor.add(asked.kind);
      answers = { ...answers, ...known.answer };
    }
  }

  /** Puts a refusal's question on the page, in place of any other. False when it asks none. */
  function ask(reply: RefusedBookingReply, press: DeskPress): boolean {
    const asked = readQuestion(reply, press);
    if (!asked) return false;
    const known = answersRef.current[asked.kind];
    const changed = Boolean(known?.facts && asked.facts && known.facts !== asked.facts);
    delete answersRef.current[asked.kind];
    // The old reason was written about other nights, so it is not offered again.
    if (changed && asked.kind !== "capacity") setReason("");
    setQuestion({ ...asked, changed });
    return true;
  }

  function changeReason(next: string) {
    // The reason being typed replaces the one already given, sent or not.
    delete answersRef.current.hosting;
    delete answersRef.current.supervision;
    setReason(next);
  }

  function drop() {
    answersRef.current = {};
    setQuestion(null);
    setReason("");
  }

  return { question, reason, changeReason, send, ask, drop };
}
