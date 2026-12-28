import { config, getLocalOrigin } from "#config";
import { appLogger } from "#observability/logger.ts";
import type { Mailer } from "#services/services.ts";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export function appUrl(path: string): string {
  const origin = config().SITE_URL || config().API_URL || getLocalOrigin();
  return new URL(path, origin).toString();
}

export function isEmailDeliveryAvailable(mailer: Mailer): boolean {
  return mailer.available() || import.meta.env.DEV || config().NODE_ENV === "test";
}

export async function sendEmail(mailer: Mailer, message: EmailMessage): Promise<void> {
  if (mailer.available()) {
    await mailer.send(message);
    return;
  }

  if (!import.meta.env.DEV && config().NODE_ENV !== "test") {
    throw new Error("Email delivery is not configured");
  }

  appLogger.info("Development email delivery", {
    to: message.to,
    subject: message.subject,
  });
}
