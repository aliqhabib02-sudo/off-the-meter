Test-only TLS material for `test/proxy.test.js`, `test/version.test.js` and the proxy mode of
`test/wire-harness.mjs`.

Nothing is stored here. The first test that needs it runs `test/make-fixtures.mjs`, which uses
the `openssl` command to make, in `generated/` (ignored by git):

- `ca.pem`: a certificate authority made for these tests. Its private key is deleted as soon as
  it has signed one certificate, and nothing trusts it: the bridge only ever accepts it when a
  test passes it in by hand.
- `origin.pem` and `origin-key.pem`: a certificate and key for a stand-in server on 127.0.0.1
  that answers as `web.whatsapp.com` and `mmg.whatsapp.net`. The key protects nothing.

Delete `generated/` at any time; the next test run makes it again.
