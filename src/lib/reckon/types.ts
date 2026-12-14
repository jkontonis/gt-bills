/**
 * Contract for talking to Reckon over HTTP: sign-in (OAuth 2 at identity.reckon.com) and the Reckon Accounts Hosted
 * API (one endpoint that takes a qbXML document and the company-file details).
 *
 * The API is slow and not real-time: a request can take minutes. A request that is still running after about two and
 * a half minutes comes back as "pending" with a RequestId to poll; it must never be sent a second time.
 */

export interface ReckonConfig {
  apiBase: string; // https://api.reckon.com/RAH (RECKON_API_BASE overrides, e.g. the local mock)
  identityBase: string; // https://identity.reckon.com (RECKON_IDENTITY_BASE overrides)
  clientId: string; // RECKON_CLIENT_ID
  clientSecret: string; // RECKON_CLIENT_SECRET
  redirectUri: string; // RECKON_REDIRECT_URI, exactly as registered with Reckon
  subscriptionKey: string; // RECKON_SUBSCRIPTION_KEY (developer portal > Profile)
  scope: string; // "openid read write offline_access"
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null; // Reckon rotates it: every refresh returns a new one that replaces the old
  expiresAt: string; // ISO time the access token stops working
}

/** The company file and the dedicated company-file user the API signs in as. */
export interface FileCredentials {
  filePath: string; // e.g. Q:\Company.QBW or \\SERVER\share$\Company.QBW
  username: string;
  password: string;
}

export interface CompanyFile {
  name: string; // display name
  path: string; // the value to send as FileName
}

export type RahErrorCode =
  | "token_invalid" // 401 from the gateway: access token expired or revoked
  | "subscription_key" // subscription key missing or wrong
  | "file_user_logged_in" // E01: the API's company-file user is already logged in somewhere
  | "single_user_mode" // E02: someone has the file open in single-user mode
  | "bad_file_credentials" // E03: company-file username or password is wrong
  | "bad_file_path" // E04: the company file path is wrong
  | "file_access_denied" // 403: no access to that (shared) file
  | "blocked" // 403: Reckon has blocked requests to this file after repeated processing errors
  | "invalid_request" // 400: something missing or malformed in the request
  | "invalid_qbxml" // 500 with a qbXML parse/deserialise message: Reckon could not read the document
  | "payload_too_large" // 5 MB limit
  | "not_found" // 404, or an unknown RequestId
  | "other";

export type RahOutcome =
  /** Reckon processed the document. `data` is the qbXML response (each request inside it has its own status). */
  | { kind: "complete"; httpStatus: number; data: string }
  /** Reckon is still working. Poll `requestId`; do not resend. */
  | { kind: "pending"; httpStatus: number; requestId: string }
  /** Reckon definitely did not process the document. `message` is plain language, safe to show staff. */
  | { kind: "rejected"; httpStatus: number; code: RahErrorCode; message: string; raw: string | null }
  /** No usable answer (network failure, timeout, gateway error). The document may or may not have been processed. */
  | { kind: "unknown"; httpStatus: number | null; message: string; raw: string | null };

export class ReckonConfigError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Reckon is not configured: missing ${missing.join(", ")}`);
    this.name = "ReckonConfigError";
  }
}

/** Sign-in with Reckon failed. `reconnect` means the stored refresh token is dead and a person must connect again. */
export class ReckonAuthError extends Error {
  constructor(
    message: string,
    public readonly reconnect: boolean,
    public readonly detail: string | null = null,
  ) {
    super(message);
    this.name = "ReckonAuthError";
  }
}
