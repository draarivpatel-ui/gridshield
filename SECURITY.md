# Security policy

## Reporting a vulnerability

Use the private GitHub Security Advisory form at [Report a vulnerability](https://github.com/draarivpatel-ui/gridshield/security/advisories/new). Do not open a public issue, pull request or discussion with exploit details.

Never include a live secret, token, cookie, private key, victim hostname or proprietary payload in a report. Use synthetic values and redacted transcripts.

## Supported versions

| Version | Status |
| --- | --- |
| latest `main` | Supported |

Security fixes are applied to the latest state of the default branch.

## Scope

This policy covers the offline GridShield browser workbench, the local static server, scenario bookmarks, digest-checked exports, print and download output, and the deterministic power-flow and resilience models.

In scope:

- A cross-site scripting or HTML injection path through scenario state, URL bookmarks, export verification input, rendered tables, diagrams or downloaded reports.
- A digest, canonicalization or bookmark-decoding flaw that causes corrupted or attacker-controlled state to be presented as verified.
- A local server flaw such as path traversal, unintended exposure outside the documented loopback interface, or response header behavior that helps attacker-controlled content execute.
- A CSV, JSON, Markdown or print export flaw that makes generated output execute a formula or script when opened.

Out of scope:

- Use of the synthetic planning model for real switching, emergency planning or reliability compliance.
- Browser vulnerabilities, operating system compromise or physical access to the machine.
- The documented numerical and modeling limits, unless a report shows a specific validation or output integrity failure.

## Coordinated disclosure

- Acknowledgment: within 3 business days.
- Initial triage: within 14 calendar days.
- Fix or mitigation target: within 90 calendar days for confirmed reports.
- Coordinated public disclosure: up to 90 days by default, adjusted by mutual agreement when exploitation or user risk requires a different date.
