# Security: name the threats of this feature, then hunt them in your diff

Functionally correct code is routinely insecure, and the failure is usually an omission (no ownership check, no limit, no escaping) that happy-path tests never touch. Generic "be secure" reminders barely help; naming the specific weaknesses of the feature at hand does.

## Procedure (every change touching untrusted input, auth, secrets, files, URLs, shell, SQL, HTML, deserialization or dependencies)

1. **Four questions**, a few lines each: What are we building (assets, entry points, who calls it)? What can go wrong? What will we do about it? How will we check we did?
2. **List the 3-5 weakness classes this feature risks** (table below), with how each would be exploited here.
3. **Code against that list**, using safe-by-construction APIs instead of careful string handling.
4. **Write abuse tests** next to the happy-path tests: another user's id, missing/expired/tampered credentials, oversized and malformed input, injection payloads, path tricks. Each must fail in the documented way, with the documented error type.
5. **Separate security pass over the diff**, hunting only the listed classes, line by line. Then report what you checked and what remains unverified. Never call code "secure"; say which threats you addressed.

## Feature -> weakness classes to hunt

| Feature | Hunt for |
|---|---|
| Handler that takes an object id | Missing authorization (CWE-862), IDOR via user-controlled key (CWE-639) |
| Any endpoint or job | Missing authentication for a critical function (CWE-306), resource exhaustion without limits (CWE-400/770) |
| SQL or query building | Injection (CWE-89) |
| Shell or subprocess | OS command injection (CWE-78) |
| HTML or templates | Cross-site scripting (CWE-79), CSRF on state-changing requests (CWE-352) |
| File names or paths from input; uploads | Path traversal (CWE-22), unrestricted upload (CWE-434) |
| Fetching URLs given by users | Server-side request forgery (CWE-918) |
| Parsing or deserializing data | Unsafe deserialization (CWE-502), crashes on malformed input (CWE-20) |
| Tokens, sessions, signatures, keys, passwords | Weak or improperly verified cryptography (CWE-327/347), hard-coded or leaked secrets (CWE-798, CWE-532), predictable values (CWE-330) |
| Error handling anywhere | Sensitive data in error messages (CWE-209), failing open (CWE-636), unhandled exceptional conditions (CWE-703) |
| New dependency | Hallucinated or typosquatted package, unpinned version |

## Rules

- **Deny by default.** Every non-public operation checks authentication and then authorization for the specific object, scoped to the caller, before doing anything else. Load objects through a query that includes the owner, not "load then compare".
- **Parse at the boundary.** Untrusted input is validated against an allowlist (type, length, charset, range, format) once, where it enters, and rejected with a typed error otherwise. Unexpected or missing fields are errors, not guesses.
- **Never assemble code from strings.** Parameterized queries, argument arrays for subprocesses (no shell), auto-escaping templates. For file paths from input: canonicalize first (resolve `..` and links), then check the result against an allowlisted root; reject absolute paths.
- **Use vetted primitives through high-level APIs** for anything cryptographic or random (the platform's `secrets`/CSPRNG, standard MAC and AEAD constructions, password hashing such as argon2, scrypt or bcrypt). Never invent a scheme. Keys come from configuration and are never logged.
- **Fail closed.** When a security check can't complete (parse error, missing config, dependency down), the answer is "no", the transaction rolls back, and the client gets a generic error while details go to the server log.
- **Every untrusted input path maps all failures to the documented error.** An unexpected exception type escaping a parser is both a crash and an information leak.
- **Bound everything that a caller controls**: sizes, counts, nesting depth, rates, time.
- **Dependencies**: prefer the standard library and what the project already uses. Before adding a package, confirm it exists in the registry under exactly that name and is the intended project; pin it.
- **Secrets** never enter source, logs, error messages, test fixtures or URLs that get logged.
