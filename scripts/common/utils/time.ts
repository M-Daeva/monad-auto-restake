const MS_PER_SECOND = 1_000;

export function getLocalBlockTime(): number {
  return Math.floor(Date.now() / MS_PER_SECOND);
}

export function wait(delayInMilliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayInMilliseconds));
}

/** Rejects if `promise` doesn't settle within `timeout` ms */
export async function specifyTimeout<T>(
  promise: Promise<T>,
  timeout: number = 5_000,
  exception: () => unknown = () => {
    throw new Error("Timeout!");
  }
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        reject(exception());
      } catch (error) {
        reject(error);
      }
    }, timeout);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

const pad = (n: number) => n.toString().padStart(2, "0");

/** Unix seconds → "DD.MM.YYYY HH:MM:SS" (UTC) */
export function epochToDateStringUTC(unixTimestamp: number | bigint): string {
  const d = new Date(Number(unixTimestamp) * MS_PER_SECOND);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
