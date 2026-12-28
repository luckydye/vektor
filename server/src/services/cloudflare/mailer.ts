import { env } from "cloudflare:workers";
import { config } from "#config";
import type { Mailer } from "#services/services.ts";
import { assertOutsideTransaction } from "#utils/transactionScope.ts";

export const objectMailer: Mailer = {
  available: () => !!config().EMAIL_FROM?.trim(),

  async send({ to, subject, text, html }) {
    assertOutsideTransaction("services.mailer.send");
    const from = config().EMAIL_FROM?.trim();
    if (!from) throw new Error("Email delivery is not configured");
    await env.EMAIL.send({ from, to, subject, text, html });
  },
};
