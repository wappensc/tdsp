---
title: "Email bridge with a mail server on the same machine"
summary: "Why the email bridge cannot send through a local mail server that offers STARTTLS with a self-signed certificate, how to recognise it, and what to do."
read_when:
  - "Running the email bridge against a mail server on localhost"
  - "The email bridge reports a self-signed certificate"
  - "Changing how the email bridge secures its SMTP or IMAP connection"
---

# Email bridge with a mail server on the same machine

**A known limitation:** the email bridge cannot send through a mail server on its own machine
that offers STARTTLS with a self-signed certificate. Reading mail from the same server works
with `IMAP_SECURE=false`.

This concerns a server reached as `localhost`, `127.0.0.0/8` or `::1`, with
`SMTP_SECURE=false`. With TLS from the first byte (`SMTP_SECURE=true`, or `IMAP_SECURE=true`,
which is the default) a self-signed certificate is refused for sending and for reading alike.
Any other host needs TLS with a valid certificate in any case
(bindings/email.md EML-7).

## How to recognise it

- `GET /mail/status` reports `smtp` with `"ok": false` and an error that starts with
  `self-signed certificate`, while `imap` is `"ok": true`.
- A request that sends mail fails with status 502 and the same error.
- The status and the `mail-tls` log event still say `plaintext-loopback` for both connections.
  For SMTP that means only that the bridge does not require TLS there.

## Why

The bridge allows a connection without TLS to a server on the same machine, because it crosses
no network. The two mail libraries treat such a server differently:

- **IMAP** (imapflow): the bridge tells it never to upgrade. It stays without TLS, whatever the
  server offers.
- **SMTP** (nodemailer): it upgrades whenever the server offers STARTTLS. From then on the
  certificate is verified, as for every server, and a self-signed one is refused.

The bridge fails on the safe side: it sends neither the password nor a mail over a connection
whose certificate it could not verify. No setting of the bridge turns the verification off.

## What to do

Either of these works:

- **Make Node.js trust the server's certificate.** Start the bridge with
  `NODE_EXTRA_CA_CERTS` set to the certificate as a PEM file. The certificate has to name the
  host exactly as `SMTP_HOST` does, `localhost` or `127.0.0.1`, among its subject alternative
  names. Set it in the environment the bridge is started from. In the bridge's `.env` file it has
  no effect.

  ```sh
  NODE_EXTRA_CA_CERTS=/path/to/mail-server.pem pnpm --filter @tdsp/email-bridge run start
  ```

- **Turn STARTTLS off in the mail server** for connections from the same machine. The bridge
  then sends without TLS, as it already reads.

Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`, which other guides suggest for this error. The
bridge asks for verification explicitly, so it would not help, and it weakens every other TLS
connection of the process.

Tried with Greenmail 2.1.17, which offers STARTTLS by default, on Node.js 26.15: the failure,
the trusted certificate for both host names, the two settings that do not help, and STARTTLS
turned off.
