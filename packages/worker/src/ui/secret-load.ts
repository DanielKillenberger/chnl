// Loads the crypto asset for the /s pages. The inline page script runs first and calls this, so a
// slow asset never delays what the page must do at once (the recipient strips the #key before this).
// The path and integrity value are compiled in: the CSP hash of the inline script pins the asset too.

import type * as SecretCrypto from "./secret-crypto.js";

declare const __SECRET_LIB_PATH__: string;
declare const __SECRET_LIB_INTEGRITY__: string;

export type SecretLib = typeof SecretCrypto;

export const loadSecretLib = () =>
  new Promise<SecretLib>((loaded, failed) => {
    const script = document.createElement("script");
    script.src = __SECRET_LIB_PATH__;
    script.integrity = __SECRET_LIB_INTEGRITY__;
    script.onload = () => loaded((globalThis as unknown as { chnlSecret: SecretLib }).chnlSecret);
    script.onerror = failed;
    document.head.append(script);
  });
