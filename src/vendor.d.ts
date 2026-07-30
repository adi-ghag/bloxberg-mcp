declare module "@bloxberg-org/cert-verifier-js-bloxberg" {
  export interface VerificationStepUpdate {
    code: string;
    label: string;
    status: string;
    errorMessage?: string;
  }

  export class Certificate {
    constructor(document: unknown, options?: Record<string, unknown>);
    init(): Promise<void>;
    verify(
      stepCallback?: (update: VerificationStepUpdate) => void,
    ): Promise<{ status: string; message: unknown }>;
    id: string;
  }

  export const VERIFICATION_STATUSES: Record<string, string>;
  export const BLOCKCHAINS: Record<string, unknown>;
}

declare module "xhr2" {
  const XMLHttpRequest: new () => unknown;
  export default XMLHttpRequest;
}
