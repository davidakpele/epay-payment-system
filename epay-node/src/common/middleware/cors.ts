import cors from "cors";

/**
 * Port of CorsAutoConfiguration (com.epay.common.config.cors) merged with
 * the CORS block in SecurityConfiguration: allowedOriginPatterns "*",
 * credentials, standard methods/headers, 1h preflight cache.
 *
 * When CORS_ALLOWED_ORIGINS is set, those exact origins are ALSO allowed
 * (with credentials, which "*" as an exact origin cannot do).
 */
export function corsMiddleware() {
  const extraOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return cors({
    origin: (origin, cb) => cb(null, true), // pattern "*" semantics
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Authorization",
      "Content-Type",
      "X-Requested-With",
      "Accept",
      "Origin",
      "X-Request-ID",
      "X-API-Version",
      "Cache-Control",
      "X-Forwarded-For",
      "X-Forwarded-Proto",
      "X-Internal-Secret",
      "X-Paystack-Signature",
      "Verifhash",
      "X-Session-ID",
      "X-Session-Expires",
    ],
    exposedHeaders: [
      "Authorization",
      "X-Request-ID",
      "X-Instance-ID",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Reset",
    ],
    maxAge: 3600,
  });
}
