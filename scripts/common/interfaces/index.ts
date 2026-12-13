export * from "./oracle";
export * from "./minter";

export type QuerySettings = {
  /** true (default): atomic units as bigint-safe number; false: UI units */
  isAtomic?: boolean;
  isDisplayed?: boolean;
};
