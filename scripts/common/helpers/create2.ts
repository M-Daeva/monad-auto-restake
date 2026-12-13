// Deterministic deployment through Arachnid's factory — the EVM counterpart of the
// forge scripts' `new C{salt: s}()` (both go through CREATE2_FACTORY, so the same
// salt + init code gives the same address).
import { concatHex, getContractAddress, type Address, type Hex } from "viem";
import { CREATE2_FACTORY } from "../config";

export interface Create2Deployment {
  address: Address;
  salt: Hex;
  initCode: Hex;
  /** factory calldata: salt ++ init code */
  data: Hex;
}

export function create2(salt: Hex, initCode: Hex): Create2Deployment {
  return {
    address: getContractAddress({
      opcode: "CREATE2",
      from: CREATE2_FACTORY,
      salt,
      bytecode: initCode,
    }),
    salt,
    initCode,
    data: concatHex([salt, initCode]),
  };
}
