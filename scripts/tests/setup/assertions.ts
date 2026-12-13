import { expect } from "vitest";

export async function shouldFailAsync(
  fn: () => Promise<unknown>,
  errorMessage?: string | RegExp
): Promise<Error> {
  try {
    await fn();
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    if (errorMessage) expect(error.message).toMatch(errorMessage);
    return error;
  }
  throw new Error("Expected the call to fail, but it succeeded");
}
