import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { textResult, errorResult } from "../client.js";

/**
 * `@bloxberg-org/cert-verifier-js-bloxberg` is a browser-only bundle: it probes
 * XMLHttpRequest, location, self, and window.document, and its embedded jsonld
 * has the Node document loader stripped (only the XHR loader ships). Shim the
 * browser globals so every environment probe consistently resolves to
 * "browser", before a lazy dynamic import so the rest of the server never pays
 * for (or breaks on) this dependency unless a certificate tool is called.
 */
let verifierModule: Promise<typeof import("@bloxberg-org/cert-verifier-js-bloxberg")> | null =
  null;

async function loadVerifier() {
  if (!verifierModule) {
    verifierModule = (async () => {
      const { default: XHR } = await import("xhr2");
      const g = globalThis as Record<string, unknown>;
      g.XMLHttpRequest ??= XHR;
      g.location ??= new URL("https://localhost/");
      g.self ??= globalThis;
      g.window ??= globalThis;
      g.document ??= {};
      return import("@bloxberg-org/cert-verifier-js-bloxberg");
    })();
  }
  return verifierModule;
}

interface VerificationStep {
  code: string;
  label: string;
  status: string;
  errorMessage?: string;
}

const certificateParam = z
  .string()
  .optional()
  .describe(
    "The Research Object Certificate as a JSON string (a Blockcerts V2/V3 / W3C Verifiable Credential document)",
  );

const urlParam = z
  .string()
  .optional()
  .describe("Alternatively, a URL to fetch the certificate JSON from");

async function resolveCertificateJson(
  certificate?: string,
  url?: string,
): Promise<unknown> {
  if (certificate) {
    return JSON.parse(certificate);
  }
  if (url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      throw new Error(`Fetching certificate failed: HTTP ${response.status}`);
    }
    return response.json();
  }
  throw new Error('Provide either "certificate" (JSON string) or "url"');
}

function summarizeIssuer(issuer: unknown): unknown {
  if (typeof issuer === "string") return issuer;
  if (issuer && typeof issuer === "object") {
    const { id, name, email, url } = issuer as Record<string, unknown>;
    return { id, name, email, url };
  }
  return issuer;
}

export function registerCertificateTools(server: McpServer): void {
  server.registerTool(
    "inspect_certificate",
    {
      title: "Inspect a Research Object Certificate",
      description:
        "Parse a bloxberg Research Object Certificate (W3C Verifiable Credential) WITHOUT verifying it: shows issuer, subject, dates, proof type, and anchoring hints. Purely local — no network calls. Use verify_certificate for cryptographic verification against the chain.",
      inputSchema: { certificate: certificateParam, url: urlParam },
    },
    async ({ certificate, url }) => {
      try {
        const doc = (await resolveCertificateJson(certificate, url)) as Record<
          string,
          unknown
        >;
        const proof = (doc.proof ?? doc.signature) as
          | Record<string, unknown>
          | undefined;
        const subject = doc.credentialSubject as Record<string, unknown> | undefined;
        return textResult({
          id: doc.id,
          type: doc.type,
          issuer: summarizeIssuer(doc.issuer ?? doc.badge),
          issued: doc.issuanceDate ?? doc.validFrom ?? doc.issuedOn,
          expires: doc.expirationDate ?? doc.validUntil ?? null,
          credentialSubject: subject,
          proof: proof
            ? {
                type: proof.type,
                created: proof.created,
                verificationMethod: proof.verificationMethod,
                proofPurpose: proof.proofPurpose,
              }
            : null,
          display: doc.display ? "(present, omitted)" : null,
          note: "Inspection only — run verify_certificate to check this credential cryptographically against the bloxberg chain.",
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "verify_certificate",
    {
      title: "Verify a Research Object Certificate",
      description:
        "Cryptographically verify a bloxberg Research Object Certificate against the blockchain using the bloxberg cert-verifier engine (@bloxberg-org/cert-verifier-js-bloxberg): format validation, MerkleProof2019 replay, on-chain Merkle root comparison, issuer identity, and status checks. Returns the final verdict plus every verification step. Note: a bare file hash cannot be verified — bloxberg anchors only Merkle batch roots on-chain, so the full credential document is required.",
      inputSchema: { certificate: certificateParam, url: urlParam },
    },
    async ({ certificate, url }) => {
      try {
        const doc = await resolveCertificateJson(certificate, url);
        const { Certificate } = await loadVerifier();

        const cert = new Certificate(doc as never);
        await cert.init();

        // The engine emits multiple updates per substep; keep the last one.
        const stepsByCode = new Map<string, VerificationStep>();
        let timeoutId: NodeJS.Timeout | undefined;
        let verification: { status: string; message: unknown };
        try {
          verification = (await Promise.race([
            cert.verify(({ code, label, status, errorMessage }: VerificationStep) => {
              stepsByCode.set(code, {
                code,
                label,
                status,
                ...(errorMessage ? { errorMessage } : {}),
              });
            }),
            new Promise((_, reject) => {
              timeoutId = setTimeout(
                () => reject(new Error("Verification timed out after 90s")),
                90_000,
              );
            }),
          ])) as { status: string; message: unknown };
        } finally {
          clearTimeout(timeoutId);
        }

        return textResult({
          verdict: verification.status,
          message: verification.message,
          certificate: {
            id: cert.id,
            name: (cert as unknown as Record<string, unknown>).name,
            issuedOn: (cert as unknown as Record<string, unknown>).issuedOn,
            chain: (cert as unknown as { chain?: { name?: string } }).chain?.name,
            transactionId: (cert as unknown as Record<string, unknown>)
              .transactionId,
          },
          steps: [...stepsByCode.values()],
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
