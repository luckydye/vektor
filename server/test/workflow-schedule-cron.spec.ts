import { describe, expect, it } from "vitest";
import { validateCronExpression } from "#jobs/workflowSchedules.ts";

describe("cron expression validation", () => {
  it("accepts 5- and 6-field expressions and nicknames", () => {
    expect(validateCronExpression("0 9 * * 1-5")).toEqual({ valid: true });
    expect(validateCronExpression("30 0 9 * * *")).toEqual({ valid: true });
    expect(validateCronExpression("@daily")).toEqual({ valid: true });
  });

  it("rejects malformed expressions with a message", () => {
    const tooFewFields = validateCronExpression("* *");
    expect(tooFewFields.valid).toBe(false);
    const outOfRange = validateCronExpression("0 99 * * *");
    expect(outOfRange.valid).toBe(false);
    expect(validateCronExpression("nonsense").valid).toBe(false);
  });

  it("rejects an unknown timezone", () => {
    expect(validateCronExpression("0 9 * * *", "Europe/Berlin")).toEqual({ valid: true });
    expect(validateCronExpression("0 9 * * *", "Mars/Olympus").valid).toBe(false);
  });
});
