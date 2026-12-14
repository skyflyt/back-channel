/**
 * https://back-channel.app/app/callback — the Back Channel Remote sign-in's Android App Link (same-account access S8,
 * src/lib/oauth.mjs BC_REMOTE_REDIRECTS). On a phone with the app, Android opens the app with this URL and this page
 * is never shown. It shows only when the app isn't installed or the link isn't verified for it: then the sign-in's
 * one-use code sits in the address bar, useless without the app's PKCE verifier, and expires in two minutes. Nothing
 * here reads it or sends it anywhere.
 */
export const metadata = { title: "Back Channel", robots: { index: false, follow: false } };

export default function AppCallback() {
  return (
    <main style={{ minHeight: "100vh", background: "#fafaf9", fontFamily: "system-ui, -apple-system, sans-serif", padding: "64px 16px" }}>
      <div style={{ maxWidth: 520, margin: "0 auto", background: "#fff", border: "1px solid #e2e8f0", borderRadius: 14, padding: 28 }}>
        <h1 style={{ fontSize: 19, fontWeight: 650, color: "#0f172a", margin: "0 0 12px" }}>Finish signing in in the Back Channel app</h1>
        <p style={{ fontSize: 15, color: "#475569", lineHeight: 1.6, margin: 0 }}>
          This page is meant to open in the Back Channel app on your phone. If you see it in a browser instead, the app
          isn&apos;t installed or couldn&apos;t open the link. Open the app and sign in again from there. Nothing was added to your account.
        </p>
      </div>
    </main>
  );
}
