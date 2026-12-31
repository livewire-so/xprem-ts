// Port of internal/handlers/uploaded_content.go.

// setUploadedContentHeaders must be called before any write, so that
// error responses carry the headers too. Uploaded bundles and assets
// are untrusted content served from the server's own origin: the CSP
// sandbox keeps a stored HTML payload from running as the dashboard,
// and nosniff keeps browsers from reinterpreting the bytes.
export function setUploadedContentHeaders(headers: Headers): void {
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  headers.set("X-Content-Type-Options", "nosniff");
}
