# Barrier controllers (gate relay)

The VMS opens a barrier by sending one signed HTTPS request to the controller of that gate.
Any controller that can receive a POST and close a relay contact works: a small PLC gateway,
a Raspberry Pi with a relay board, or the access-control vendor's own HTTP bridge.

## Setting up a controller

1. **Gates & barriers → Add controller** (administrators only).
2. Enter the controller's address, e.g. `https://10.20.0.15/vms/command`.
   - In production the address must be `https://`. For controllers on a closed plant network,
     set `GATE_RELAY_ALLOW_HTTP=true` on the API server.
   - Addresses that contain a user name or password are refused.
3. Copy the secret shown once into the controller. If it is lost, choose **Issue a new secret**:
   the old one stops working at once.
4. Press **Test**. The controller receives a `PING` and should answer `200`.
5. Optionally tick **Open by itself after a granted check-in / check-out**.

## The request

```
POST <controller address>
Content-Type: application/json
X-VMS-Timestamp: 1765100000
X-VMS-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
Idempotency-Key: <commandId>

{ "version": 1, "commandId": "…", "action": "OPEN" | "PING", "direction": "ENTRY" | "EXIT" | null,
  "trigger": "MANUAL" | "AUTOMATIC" | "TEST", "gate": { "id", "code", "name" }, "device": { "code" },
  "reason": "…", "issuedAt": "…", "expiresAt": "…" }
```

Any `2xx` answer counts as "barrier opened". Anything else, no answer within the timeout, or a redirect
is recorded as a failure and shown to the guard, who opens the barrier by hand.

## What the controller must check

- The signature, compared in constant time, against the raw body exactly as received.
- The timestamp: refuse anything more than 30 seconds from its own clock (keep NTP running).
- `expiresAt`: refuse a command that arrives after it (commands live 15 seconds and are never retried).
- `commandId`: act on each one once (remember the last few hundred).

## Reference controller

`tools/gate-controller/controller.mjs` is a dependency-free Node.js controller that does all of the
checks above and runs a command of your choice to pulse the relay:

```bash
GATE_SECRET='<secret from the VMS>' RELAY_COMMAND='gpioset gpiochip0 17=1 && sleep 1 && gpioset gpiochip0 17=0' \
  PORT=8443 TLS_CERT=cert.pem TLS_KEY=key.pem node tools/gate-controller/controller.mjs
```

Without `RELAY_COMMAND` it only logs what it would do, which is useful for a first test.

## Records

Every command is kept in `gate_commands` (who, why, result, time taken). Manual openings also add a
`MANUAL_OPEN` gate event and a `GATE_OPENED_MANUALLY` audit entry. The application cannot delete commands.
Automatic openings are triggered by the database after a granted gate event is committed, and each event
opens the barrier at most once even with several API servers running.
