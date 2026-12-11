import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey
} from "jose";

export const TASKER_ACCESS_ISSUER = "https://sahilagentserver.cloudflareaccess.com";
export const TASKER_ACCESS_JWKS_URL = new URL(
  `${TASKER_ACCESS_ISSUER}/cdn-cgi/access/certs`
);

const productionJwks = createRemoteJWKSet(TASKER_ACCESS_JWKS_URL);

export type AccessAssertionVerifier = (input: {
  readonly assertion: string;
  readonly audience: string;
}) => Promise<void>;

/** Build a strict Cloudflare Access verifier. The resolver parameter supports local JWKS tests. */
export function createAccessAssertionVerifier(
  resolver: JWTVerifyGetKey = productionJwks
): AccessAssertionVerifier {
  return async ({ assertion, audience }) => {
    if (!isCompactJwt(assertion)) {
      throw new Error("Access assertion must be a signed JWT");
    }
    const { payload, protectedHeader } = await jwtVerify(assertion, resolver, {
      algorithms: ["RS256"],
      audience,
      issuer: TASKER_ACCESS_ISSUER,
      requiredClaims: ["exp"]
    });

    const audiences = typeof payload.aud === "string" ? [payload.aud] : payload.aud;
    if (
      protectedHeader.alg !== "RS256" ||
      audiences?.length !== 1 ||
      audiences[0] !== audience
    ) {
      throw new Error("Access assertion has an invalid audience");
    }
  };
}

function isCompactJwt(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
}
