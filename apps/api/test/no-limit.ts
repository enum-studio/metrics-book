/** A rate limiter that lets every call through, for tests of something else. */
export const noLimit = {
  take: () => Promise.resolve({ allowed: true as const }),
};
